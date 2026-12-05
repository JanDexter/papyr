//! End-to-end integration tests for `papyr-relay` (#4).

use ed25519_dalek::{Signer, SigningKey};
use flate2::read::GzDecoder;
use futures_util::{SinkExt, StreamExt};
use papyr_core::p2p::{
    encode_base64url, room_id_v1, room_id_v2, DeniedCode, RejectCode, FRAME_VERSION_1,
    FRAME_VERSION_2, GCM_TAG_BYTES, IV_BYTES, KIND_AUTH, KIND_AWARENESS, KIND_LIST, KIND_PROOF,
    KIND_SNAPSHOT, KIND_UPDATE, S_ACK, S_AWARENESS, S_CHALLENGE, S_DENIED, S_ENTRY, S_MEMBERS,
    S_REJECT, S_SNAPSHOT, S_SYNCED,
};
use papyr_relay::config::Config;
use papyr_relay::hooks::{AuthHook, RelayExtensions, UpgradeContext, UpgradeRejection};
use papyr_relay::log::{LogLevel, Logger};
use papyr_relay::{start_relay, start_relay_with};
use std::collections::HashMap;
use std::io::Read;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::Message;

static TEST_SEQ: AtomicU64 = AtomicU64::new(1);

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "papyr-relay-int-{}-{}-{}",
        name,
        std::process::id(),
        TEST_SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn test_config(data_dir: PathBuf, overrides: &[(&str, &str)]) -> Config {
    let mut m: HashMap<String, String> = HashMap::new();
    m.insert("HOST".into(), "127.0.0.1".into());
    m.insert("PORT".into(), "0".into());
    m.insert("DATA_DIR".into(), data_dir.display().to_string());
    m.insert("LOG_LEVEL".into(), "silent".into());
    for (k, v) in overrides {
        m.insert((*k).into(), (*v).into());
    }
    Config::from_map(&m).unwrap()
}

fn keypair(seed: u8) -> (SigningKey, String) {
    let sk = SigningKey::from_bytes(&[seed; 32]);
    let pk = encode_base64url(sk.verifying_key().as_bytes());
    (sk, pk)
}

fn sign(sk: &SigningKey, parts: &[&[u8]]) -> [u8; 64] {
    let mut msg = Vec::new();
    for p in parts {
        msg.extend_from_slice(p);
    }
    sk.sign(&msg).to_bytes()
}

fn make_v1_proof(sk: &SigningKey, room_id: &str, nonce: &[u8]) -> Vec<u8> {
    let sig = sign(sk, &[b"papyr-proof-v1", room_id.as_bytes(), nonce]);
    let mut out = vec![FRAME_VERSION_1, KIND_PROOF];
    out.extend_from_slice(&sig);
    out
}

fn make_v1_update(sk: &SigningKey, room_id: &str, body_tag: u8) -> Vec<u8> {
    let head = [FRAME_VERSION_1, KIND_UPDATE];
    let rest = vec![body_tag; IV_BYTES + GCM_TAG_BYTES + 8];
    let sig = sign(sk, &[b"papyr-frame-v1", room_id.as_bytes(), &head, &rest]);
    let mut out = Vec::new();
    out.extend_from_slice(&head);
    out.extend_from_slice(&sig);
    out.extend_from_slice(&rest);
    out
}

fn make_v1_snapshot(sk: &SigningKey, room_id: &str, up_to: u32) -> Vec<u8> {
    let mut head = vec![FRAME_VERSION_1, KIND_SNAPSHOT];
    head.extend_from_slice(&up_to.to_be_bytes());
    let rest = vec![0x99u8; IV_BYTES + GCM_TAG_BYTES + 12];
    let sig = sign(sk, &[b"papyr-frame-v1", room_id.as_bytes(), &head, &rest]);
    let mut out = Vec::new();
    out.extend_from_slice(&head);
    out.extend_from_slice(&sig);
    out.extend_from_slice(&rest);
    out
}

fn make_v2_auth(sk: &SigningKey, room_id: &str, nonce: &[u8], bind: Option<&[u8]>) -> Vec<u8> {
    let who = sk.verifying_key().to_bytes();
    let tail = bind.unwrap_or(&[]);
    let sig = sign(sk, &[b"papyr-auth-v2", room_id.as_bytes(), nonce, &who, tail]);
    let mut out = vec![FRAME_VERSION_2, KIND_AUTH];
    out.extend_from_slice(&who);
    out.extend_from_slice(&sig);
    out.extend_from_slice(tail);
    out
}

fn make_v2_list(owner_sk: &SigningKey, room_id: &str, json_val: serde_json::Value) -> Vec<u8> {
    let json_bytes = serde_json::to_vec(&json_val).unwrap();
    let sig = sign(owner_sk, &[b"papyr-list-v2", room_id.as_bytes(), &json_bytes]);
    let mut out = vec![FRAME_VERSION_2, KIND_LIST];
    out.extend_from_slice(&sig);
    out.extend_from_slice(&json_bytes);
    out
}

fn make_v2_update(sk: &SigningKey, room_id: &str, epoch: u32, tag: u8) -> Vec<u8> {
    let mut head = vec![FRAME_VERSION_2, KIND_UPDATE];
    head.extend_from_slice(&epoch.to_be_bytes());
    head.extend_from_slice(sk.verifying_key().as_bytes());
    let rest = vec![tag; IV_BYTES + GCM_TAG_BYTES + 8];
    let sig = sign(sk, &[b"papyr-frame-v1", room_id.as_bytes(), &head, &rest]);
    let mut out = Vec::new();
    out.extend_from_slice(&head);
    out.extend_from_slice(&sig);
    out.extend_from_slice(&rest);
    out
}

async fn raw_http(port: u16, req_line: &str, headers: &[(&str, &str)]) -> (u16, HashMap<String, String>, Vec<u8>) {
    let mut stream = TcpStream::connect(format!("127.0.0.1:{port}")).await.unwrap();
    let mut raw = format!("{req_line} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n");
    for (k, v) in headers {
        raw.push_str(&format!("{k}: {v}\r\n"));
    }
    raw.push_str("\r\n");
    stream.write_all(raw.as_bytes()).await.unwrap();
    let mut resp = Vec::new();
    stream.read_to_end(&mut resp).await.unwrap();
    let split = resp.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
    let head = std::str::from_utf8(&resp[..split]).unwrap();
    let body = resp[split + 4..].to_vec();
    let mut lines = head.lines();
    let status: u16 = lines
        .next()
        .unwrap()
        .split_whitespace()
        .nth(1)
        .unwrap()
        .parse()
        .unwrap();
    let mut hdrs = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            hdrs.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    (status, hdrs, body)
}

async fn next_binary<S>(ws: &mut tokio_tungstenite::WebSocketStream<S>) -> Vec<u8>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    loop {
        match tokio::time::timeout(std::time::Duration::from_secs(5), ws.next())
            .await
            .expect("timed out waiting for ws frame")
        {
            Some(Ok(Message::Binary(b))) => return b.to_vec(),
            Some(Ok(Message::Ping(_))) | Some(Ok(Message::Pong(_))) => continue,
            other => panic!("unexpected ws message: {other:?}"),
        }
    }
}

#[tokio::test]
async fn static_serving_security_headers_gzip_etag_dotfiles_and_metrics() {
    let dir = temp_dir("static");
    let site = dir.join("dist");
    std::fs::create_dir_all(site.join("assets")).unwrap();
    std::fs::create_dir_all(site.join("texlive/engine")).unwrap();
    std::fs::create_dir_all(site.join("texlive/pdftex")).unwrap();
    std::fs::create_dir_all(site.join(".git")).unwrap();

    std::fs::write(site.join("index.html"), "<!doctype html><title>Papyr</title>").unwrap();
    std::fs::write(site.join("assets/app-123.js"), "console.log(1);").unwrap();
    std::fs::write(site.join("texlive/engine/swiftlatexpdftex.wasm"), vec![7u8; 64 * 1024]).unwrap();
    std::fs::write(site.join("texlive/pdftex/article.cls"), "x".repeat(4096)).unwrap();
    std::fs::write(site.join("texlive/pdftex/tiny.sty"), "x").unwrap();
    std::fs::write(site.join(".env"), "SECRET=1").unwrap();
    std::fs::write(site.join(".git/config"), "SECRET=1").unwrap();

    let metrics_token = "metrics-token-1b8e6d4c2a907f35";
    let cfg = test_config(
        dir.join("data"),
        &[
            ("STATIC_DIR", site.to_str().unwrap()),
            ("METRICS_TOKEN", metrics_token),
        ],
    );
    let relay = start_relay(cfg).await.unwrap();
    let port = relay.port();

    // /healthz
    let (status, _, body) = raw_http(port, "GET /healthz", &[]).await;
    assert_eq!(status, 200);
    assert_eq!(body, b"ok");

    // Root HTML with CSP + hardening headers
    let (status, hdrs, _) = raw_http(port, "GET /", &[]).await;
    assert_eq!(status, 200);
    let csp = hdrs.get("content-security-policy").unwrap();
    assert!(csp.contains("default-src 'self'"));
    assert!(csp.contains("script-src 'self' 'wasm-unsafe-eval'"));
    assert!(csp.contains("frame-ancestors 'none'"));
    assert_eq!(hdrs.get("x-content-type-options").map(String::as_str), Some("nosniff"));
    assert_eq!(hdrs.get("x-frame-options").map(String::as_str), Some("DENY"));
    assert_eq!(hdrs.get("cache-control").map(String::as_str), Some("no-cache"));
    let etag = hdrs.get("etag").unwrap().clone();

    // Conditional 304 keeps security headers
    let (status, hdrs304, body304) = raw_http(port, "GET /", &[("If-None-Match", &etag)]).await;
    assert_eq!(status, 304);
    assert!(body304.is_empty());
    assert!(hdrs304.contains_key("content-security-policy"));

    // Hashed asset immutable caching
    let (status, hdrs, _) = raw_http(port, "GET /assets/app-123.js", &[]).await;
    assert_eq!(status, 200);
    assert!(hdrs.get("cache-control").unwrap().contains("immutable"));

    // SPA fallback vs missing file with extension
    let (status, hdrs, _) = raw_http(port, "GET /s", &[]).await;
    assert_eq!(status, 200);
    assert!(hdrs.get("content-type").unwrap().contains("text/html"));
    let (status, _, _) = raw_http(port, "GET /texlive/pdftex/missing.sty", &[]).await;
    assert_eq!(status, 404);

    // Gzip for WASM & TeX class > 1 KiB, not tiny files
    let (status, hdrs, body) = raw_http(
        port,
        "GET /texlive/engine/swiftlatexpdftex.wasm",
        &[("Accept-Encoding", "gzip")],
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(hdrs.get("content-type").map(String::as_str), Some("application/wasm"));
    assert_eq!(hdrs.get("content-encoding").map(String::as_str), Some("gzip"));
    let mut dec = GzDecoder::new(body.as_slice());
    let mut inflated = Vec::new();
    dec.read_to_end(&mut inflated).unwrap();
    assert_eq!(inflated, vec![7u8; 64 * 1024]);

    let (status, hdrs, _) = raw_http(
        port,
        "GET /texlive/pdftex/tiny.sty",
        &[("Accept-Encoding", "gzip")],
    )
    .await;
    assert_eq!(status, 200);
    assert!(!hdrs.contains_key("content-encoding"));

    // Dotfiles blocked
    for bad in ["/.env", "/%2eenv", "/.git/config"] {
        let (status, _, body) = raw_http(port, &format!("GET {bad}"), &[]).await;
        assert_eq!(status, 404, "{bad} must be 404");
        assert!(!String::from_utf8_lossy(&body).contains("SECRET"));
    }

    // /metrics auth
    let (status, _, _) = raw_http(port, "GET /metrics", &[]).await;
    assert_eq!(status, 401);
    let (status, hdrs, body) = raw_http(
        port,
        "GET /metrics",
        &[("Authorization", &format!("Bearer {metrics_token}"))],
    )
    .await;
    assert_eq!(status, 200);
    assert!(hdrs.get("content-type").unwrap().starts_with("text/plain; version=0.0.4"));
    let metrics_text = String::from_utf8(body).unwrap();
    assert!(metrics_text.contains("papyr_relay_open_connections 0"));
    assert!(metrics_text.contains("papyr_relay_frames_received_total{kind=\"update\"} 0"));

    relay.close().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn v1_room_sync_compaction_viewer_guard_and_restart_persistence() {
    let dir = temp_dir("v1");
    let data_dir = dir.join("data");
    let relay = start_relay(test_config(data_dir.clone(), &[])).await.unwrap();
    let (sk, pk_b64) = keypair(11);
    let room_id = room_id_v1(sk.verifying_key().as_bytes());
    let url = format!("ws://127.0.0.1:{}/rooms/{room_id}?pk={pk_b64}", relay.port());

    // Editor A connects, answers challenge, receives S_SYNCED(0, 0)
    let (mut editor, _) = connect_async(&url).await.unwrap();
    let chal = next_binary(&mut editor).await;
    assert_eq!(chal[0], S_CHALLENGE);
    let synced = next_binary(&mut editor).await;
    assert_eq!(synced[0], S_SYNCED);
    editor
        .send(Message::Binary(make_v1_proof(&sk, &room_id, &chal[1..]).into()))
        .await
        .unwrap();

    // Viewer B connects (never sends proof)
    let (mut viewer, _) = connect_async(&url).await.unwrap();
    let _ = next_binary(&mut viewer).await; // S_CHALLENGE
    let _ = next_binary(&mut viewer).await; // S_SYNCED

    // Editor sends two updates -> receives S_ACK(0), S_ACK(1); viewer receives S_ENTRY(0), S_ENTRY(1)
    let upd0 = make_v1_update(&sk, &room_id, 0x11);
    let upd1 = make_v1_update(&sk, &room_id, 0x22);
    editor.send(Message::Binary(upd0.clone().into())).await.unwrap();
    let ack0 = next_binary(&mut editor).await;
    assert_eq!(ack0, [S_ACK, 0, 0, 0, 0]);
    let entry0 = next_binary(&mut viewer).await;
    assert_eq!(entry0[0], S_ENTRY);
    assert_eq!(&entry0[5..], upd0.as_slice());

    editor.send(Message::Binary(upd1.clone().into())).await.unwrap();
    let ack1 = next_binary(&mut editor).await;
    assert_eq!(ack1, [S_ACK, 0, 0, 0, 1]);
    let _entry1 = next_binary(&mut viewer).await;

    // Viewer replaying editor's signed frame is rejected with NOT_EDITOR (#101)
    viewer.send(Message::Binary(upd0.clone().into())).await.unwrap();
    let rej = next_binary(&mut viewer).await;
    assert_eq!(rej, [S_REJECT, RejectCode::NotEditor.as_u8()]);

    // Awareness frame passes through without proof
    let mut aware = vec![FRAME_VERSION_1, KIND_AWARENESS];
    aware.extend_from_slice(&[0xaa; IV_BYTES + GCM_TAG_BYTES + 4]);
    viewer.send(Message::Binary(aware.clone().into())).await.unwrap();
    let recv_aware = next_binary(&mut editor).await;
    assert_eq!(recv_aware[0], S_AWARENESS);
    assert_eq!(&recv_aware[1..], aware.as_slice());

    // Editor compacts upTo = 1
    let snap = make_v1_snapshot(&sk, &room_id, 1);
    editor.send(Message::Binary(snap.clone().into())).await.unwrap();
    let snap_ack = next_binary(&mut editor).await;
    assert_eq!(snap_ack, [S_ACK, 0, 0, 0, 1]);

    drop(editor);
    drop(viewer);
    relay.close().await;

    // Restart relay on same DATA_DIR; late joiner receives snapshot(base=1) + entry(1) + synced(1, 2)
    let relay2 = start_relay(test_config(data_dir, &[])).await.unwrap();
    let url2 = format!("ws://127.0.0.1:{}/rooms/{room_id}?pk={pk_b64}", relay2.port());
    let (mut late, _) = connect_async(&url2).await.unwrap();
    let _chal = next_binary(&mut late).await;
    let m_snap = next_binary(&mut late).await;
    assert_eq!(m_snap[0], S_SNAPSHOT);
    assert_eq!(&m_snap[1..5], &1u32.to_be_bytes());
    assert_eq!(&m_snap[5..], snap.as_slice());
    let m_entry = next_binary(&mut late).await;
    assert_eq!(m_entry[0], S_ENTRY);
    assert_eq!(&m_entry[1..5], &1u32.to_be_bytes());
    assert_eq!(&m_entry[5..], upd1.as_slice());
    let m_sync = next_binary(&mut late).await;
    assert_eq!(m_sync[0], S_SYNCED);
    assert_eq!(&m_sync[1..5], &1u32.to_be_bytes());
    assert_eq!(&m_sync[5..9], &2u32.to_be_bytes());

    drop(late);
    relay2.close().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn v2_member_room_invite_epoch_and_live_revocation() {
    let dir = temp_dir("v2");
    let relay = start_relay(test_config(dir.join("data"), &[])).await.unwrap();

    let (owner_sk, owner_pk) = keypair(21);
    let (edie_sk, edie_pk) = keypair(22);
    let (inv_sk, inv_pk) = keypair(23);
    let room_id = room_id_v2(owner_sk.verifying_key().as_bytes());
    let url = format!("ws://127.0.0.1:{}/rooms/{room_id}?pk={owner_pk}", relay.port());

    // Owner connects & authenticates
    let (mut owner_ws, _) = connect_async(&url).await.unwrap();
    let chal = next_binary(&mut owner_ws).await;
    assert_eq!(chal[0], S_CHALLENGE);
    owner_ws
        .send(Message::Binary(make_v2_auth(&owner_sk, &room_id, &chal[1..], None).into()))
        .await
        .unwrap();
    assert_eq!(next_binary(&mut owner_ws).await[0], S_MEMBERS);
    assert_eq!(next_binary(&mut owner_ws).await[0], S_SYNCED);

    // Owner publishes v1 member list with an editor invite (epoch 1)
    let list1 = make_v2_list(
        &owner_sk,
        &room_id,
        serde_json::json!({
            "v": 2, "room": room_id, "version": 1, "epoch": 1,
            "members": [],
            "invites": [{ "id": inv_pk, "role": "editor", "expires": 0 }]
        }),
    );
    owner_ws.send(Message::Binary(list1.into())).await.unwrap();
    assert_eq!(next_binary(&mut owner_ws).await, [S_ACK, 0, 0, 0, 1]);
    assert_eq!(next_binary(&mut owner_ws).await[0], S_MEMBERS);

    // Edie joins using the one-time invite
    let (mut edie_ws, _) = connect_async(&url).await.unwrap();
    let e_chal = next_binary(&mut edie_ws).await;
    let x = [0x55u8; 32];
    let bind_sig = sign(
        &inv_sk,
        &[b"papyr-bind-v2", room_id.as_bytes(), edie_sk.verifying_key().as_bytes(), &x],
    );
    let mut bind = Vec::new();
    bind.extend_from_slice(&x);
    bind.extend_from_slice(inv_sk.verifying_key().as_bytes());
    bind.extend_from_slice(&bind_sig);
    edie_ws
        .send(Message::Binary(
            make_v2_auth(&edie_sk, &room_id, &e_chal[1..], Some(&bind)).into(),
        ))
        .await
        .unwrap();
    assert_eq!(next_binary(&mut edie_ws).await[0], S_MEMBERS);
    assert_eq!(next_binary(&mut edie_ws).await[0], S_SYNCED);
    // Owner learns Edie took the invite via broadcast S_MEMBERS
    assert_eq!(next_binary(&mut owner_ws).await[0], S_MEMBERS);

    // Edie writes under epoch 1 -> accepted; epoch 0 -> STALE_EPOCH
    let bad_epoch = make_v2_update(&edie_sk, &room_id, 0, 0x01);
    edie_ws.send(Message::Binary(bad_epoch.into())).await.unwrap();
    assert_eq!(next_binary(&mut edie_ws).await, [S_REJECT, RejectCode::StaleEpoch.as_u8()]);

    let good_upd = make_v2_update(&edie_sk, &room_id, 1, 0x77);
    edie_ws.send(Message::Binary(good_upd.clone().into())).await.unwrap();
    assert_eq!(next_binary(&mut edie_ws).await, [S_ACK, 0, 0, 0, 0]);
    let owner_got = next_binary(&mut owner_ws).await;
    assert_eq!(owner_got[0], S_ENTRY);
    assert_eq!(&owner_got[5..], good_upd.as_slice());

    // Owner publishes list v2 (epoch 2) removing Edie & invite -> Edie receives S_DENIED(REMOVED) immediately
    let list2 = make_v2_list(
        &owner_sk,
        &room_id,
        serde_json::json!({
            "v": 2, "room": room_id, "version": 2, "epoch": 2,
            "members": [],
            "invites": []
        }),
    );
    owner_ws.send(Message::Binary(list2.into())).await.unwrap();
    assert_eq!(next_binary(&mut owner_ws).await, [S_ACK, 0, 0, 0, 2]);
    assert_eq!(next_binary(&mut owner_ws).await[0], S_MEMBERS);

    let denied = next_binary(&mut edie_ws).await;
    assert_eq!(denied, [S_DENIED, DeniedCode::Removed.as_u8()]);

    // Reconnecting as Edie (without invite) gets S_DENIED(NOT_MEMBER)
    let (mut edie2, _) = connect_async(&url).await.unwrap();
    let e2_chal = next_binary(&mut edie2).await;
    edie2
        .send(Message::Binary(
            make_v2_auth(&edie_sk, &room_id, &e2_chal[1..], None).into(),
        ))
        .await
        .unwrap();
    assert_eq!(next_binary(&mut edie2).await, [S_DENIED, DeniedCode::NotMember.as_u8()]);

    // Reconnecting with the already-used invite gets S_DENIED(USED)
    let (mut edie3, _) = connect_async(&url).await.unwrap();
    let e3_chal = next_binary(&mut edie3).await;
    edie3
        .send(Message::Binary(
            make_v2_auth(&edie_sk, &room_id, &e3_chal[1..], Some(&bind)).into(),
        ))
        .await
        .unwrap();
    assert_eq!(next_binary(&mut edie3).await, [S_DENIED, DeniedCode::Used.as_u8()]);
    let _ = edie_pk;

    drop(owner_ws);
    relay.close().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn upgrade_rejects_bad_token_origin_key_and_custom_auth_hook() {
    struct DenyHook;
    impl AuthHook for DenyHook {
        fn authorize_upgrade(&self, ctx: &UpgradeContext<'_>) -> Result<(), UpgradeRejection> {
            if ctx.origin == Some("https://blocked-by-hook.example") {
                return Err(UpgradeRejection {
                    status: 403,
                    reason: "hook_denied",
                });
            }
            Ok(())
        }
    }

    let dir = temp_dir("hardening");
    let cfg = test_config(
        dir.join("data"),
        &[
            ("RELAY_ACCESS_TOKEN", "secret-tok"),
            ("ALLOWED_ORIGINS", "https://ok.example,https://blocked-by-hook.example"),
        ],
    );
    let mut ext = RelayExtensions::default_for(&cfg);
    ext.auth = Arc::new(DenyHook);
    let relay = start_relay_with(cfg, ext, Logger::new(LogLevel::Silent, vec![]))
        .await
        .unwrap();

    let (sk, pk) = keypair(31);
    let room_id = room_id_v1(sk.verifying_key().as_bytes());
    let base = format!("ws://127.0.0.1:{}", relay.port());

    // Wrong token -> 401
    let err = connect_async(format!("{base}/rooms/{room_id}?pk={pk}&t=wrong"))
        .await
        .unwrap_err();
    assert!(err.to_string().contains("401"), "{err}");

    // Bad origin -> 403
    let mut req = format!("{base}/rooms/{room_id}?pk={pk}&t=secret-tok")
        .into_client_request()
        .unwrap();
    req.headers_mut().insert("Origin", "https://evil.example".parse().unwrap());
    let err = connect_async(req).await.unwrap_err();
    assert!(err.to_string().contains("403"), "{err}");

    // Custom Open Core AuthHook rejection -> 403
    let mut req2 = format!("{base}/rooms/{room_id}?pk={pk}&t=secret-tok")
        .into_client_request()
        .unwrap();
    req2.headers_mut()
        .insert("Origin", "https://blocked-by-hook.example".parse().unwrap());
    let err = connect_async(req2).await.unwrap_err();
    assert!(err.to_string().contains("403"), "{err}");

    // Allowed origin + valid token -> 101 Switching Protocols
    let mut req3 = format!("{base}/rooms/{room_id}?pk={pk}&t=secret-tok")
        .into_client_request()
        .unwrap();
    req3.headers_mut().insert("Origin", "https://ok.example".parse().unwrap());
    let (mut ws, _) = connect_async(req3).await.unwrap();
    assert_eq!(next_binary(&mut ws).await[0], S_CHALLENGE);

    drop(ws);
    relay.close().await;
    let _ = std::fs::remove_dir_all(&dir);
}
