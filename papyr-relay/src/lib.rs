//! Papyr self-hosted E2EE WebSocket relay and static web server (#4).

pub mod config;
pub mod hooks;
pub mod http_static;
pub mod log;
pub mod metrics;
pub mod store;
pub mod ws;

use crate::config::Config;
use crate::hooks::{AuditEvent, RelayExtensions, UpgradeContext};
use crate::log::{fields, Logger};
use crate::metrics::{constant_time_eq, metrics_authorized, Metrics, MetricsSnapshot};
use crate::store::{Room, RoomStore};
use crate::ws::{run_ws_session, RoomAuthMode, SessionContext};
use bytes::Bytes;
use http::{header, Method, Request, Response, StatusCode};
use http_body_util::Full;
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use papyr_core::p2p::{is_valid_id, member_room_key, room_tag, verify_key_for_room_v1};
use serde_json::Value;
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tokio_tungstenite::tungstenite::handshake::derive_accept_key;
use tokio_tungstenite::tungstenite::protocol::{Role, WebSocketConfig};
use tokio_tungstenite::WebSocketStream;

struct SharedState {
    config: Arc<Config>,
    extensions: RelayExtensions,
    store: Arc<RoomStore>,
    metrics: Arc<Metrics>,
    logger: Logger,
    open_connections: AtomicUsize,
    pending_upgrades: AtomicUsize,
    per_ip: StdMutex<HashMap<String, usize>>,
}

impl SharedState {
    fn try_acquire_conn(self: &Arc<Self>, ip: String) -> Result<ConnectionPermit, (u16, &'static str)> {
        let mut per_ip = self.per_ip.lock().unwrap();
        let total = self.open_connections.load(Ordering::SeqCst)
            + self.pending_upgrades.load(Ordering::SeqCst);
        if total >= self.config.max_connections {
            return Err((503, "max_connections"));
        }
        if self.config.max_connections_per_ip > 0 {
            let count = per_ip.get(&ip).copied().unwrap_or(0);
            if count >= self.config.max_connections_per_ip {
                return Err((429, "per_ip"));
            }
        }
        *per_ip.entry(ip.clone()).or_insert(0) += 1;
        self.pending_upgrades.fetch_add(1, Ordering::SeqCst);
        Ok(ConnectionPermit {
            state: self.clone(),
            ip,
            is_open: false,
            is_pending: true,
        })
    }
}

/// RAII connection accounting guard: guarantees `pending_upgrades`,
/// `open_connections`, and `per_ip` are released on any early return or drop.
struct ConnectionPermit {
    state: Arc<SharedState>,
    ip: String,
    is_open: bool,
    is_pending: bool,
}

impl ConnectionPermit {
    fn mark_open(&mut self) {
        if self.is_pending {
            self.is_pending = false;
            self.state.pending_upgrades.fetch_sub(1, Ordering::SeqCst);
        }
        if !self.is_open {
            self.is_open = true;
            self.state.open_connections.fetch_add(1, Ordering::SeqCst);
        }
    }
}

impl Drop for ConnectionPermit {
    fn drop(&mut self) {
        if self.is_pending {
            self.state.pending_upgrades.fetch_sub(1, Ordering::SeqCst);
        }
        if self.is_open {
            self.state.open_connections.fetch_sub(1, Ordering::SeqCst);
        }
        let mut per_ip = self.state.per_ip.lock().unwrap();
        if let Some(n) = per_ip.get_mut(&self.ip) {
            if *n <= 1 {
                per_ip.remove(&self.ip);
            } else {
                *n -= 1;
            }
        }
    }
}

pub struct RelayServer {
    pub addr: SocketAddr,
    pub store: Arc<RoomStore>,
    pub metrics: Arc<Metrics>,
    pub logger: Logger,
    shutdown_tx: Option<oneshot::Sender<()>>,
    task: Option<tokio::task::JoinHandle<()>>,
}

impl RelayServer {
    pub fn port(&self) -> u16 {
        self.addr.port()
    }

    pub async fn close(mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
        self.store.close().await;
    }
}

pub async fn start_relay(config: Config) -> std::io::Result<RelayServer> {
    let extensions = RelayExtensions::default_for(&config);
    let logger = Logger::new(
        config.log_level,
        vec![config.access_token.clone(), config.metrics_token.clone()],
    );
    start_relay_with(config, extensions, logger).await
}

pub async fn start_relay_with(
    config: Config,
    extensions: RelayExtensions,
    logger: Logger,
) -> std::io::Result<RelayServer> {
    let config = Arc::new(config);
    let metrics = Arc::new(Metrics::new());
    let store = Arc::new(RoomStore::new(
        config.data_dir.clone(),
        extensions.quota.clone(),
        config.max_total_bytes,
        logger.clone(),
    ));
    store.init().await?;

    let bind_addr = format!("{}:{}", config.host, config.port);
    let listener = TcpListener::bind(&bind_addr).await?;
    let local_addr = listener.local_addr()?;

    let shared = Arc::new(SharedState {
        config,
        extensions,
        store: store.clone(),
        metrics: metrics.clone(),
        logger: logger.clone(),
        open_connections: AtomicUsize::new(0),
        pending_upgrades: AtomicUsize::new(0),
        per_ip: StdMutex::new(HashMap::new()),
    });

    let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();

    let accept_shared = shared.clone();
    let task = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut shutdown_rx => break,
                accepted = listener.accept() => {
                    let Ok((stream, peer_addr)) = accepted else { continue };
                    let state = accept_shared.clone();
                    tokio::spawn(async move {
                        let io = TokioIo::new(stream);
                        let svc = service_fn(move |req: Request<Incoming>| {
                            let state = state.clone();
                            async move { Ok::<_, hyper::Error>(handle_request(state, peer_addr, req).await) }
                        });
                        let _ = http1::Builder::new()
                            .serve_connection(io, svc)
                            .with_upgrades()
                            .await;
                    });
                }
            }
        }
    });

    Ok(RelayServer {
        addr: local_addr,
        store,
        metrics,
        logger,
        shutdown_tx: Some(shutdown_tx),
        task: Some(task),
    })
}

fn is_websocket_upgrade(req: &Request<Incoming>) -> bool {
    let upgrade_ws = req
        .headers()
        .get(header::UPGRADE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("websocket"));
    let conn_upgrade = req
        .headers()
        .get(header::CONNECTION)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| {
            v.split(',')
                .any(|part| part.trim().eq_ignore_ascii_case("upgrade"))
        });
    upgrade_ws && conn_upgrade
}

fn client_ip(config: &Config, req: &Request<Incoming>, peer_addr: SocketAddr) -> String {
    if config.trust_proxy {
        if let Some(xff) = req.headers().get("x-forwarded-for").and_then(|v| v.to_str().ok()) {
            if let Some(last) = xff.split(',').map(str::trim).rfind(|s| !s.is_empty()) {
                return last.to_string();
            }
        }
    }
    peer_addr.ip().to_string()
}

fn text_response(status: StatusCode, body: &'static str) -> Response<Full<Bytes>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain")
        .body(Full::new(Bytes::from_static(body.as_bytes())))
        .unwrap()
}

async fn handle_request(
    state: Arc<SharedState>,
    peer_addr: SocketAddr,
    req: Request<Incoming>,
) -> Response<Full<Bytes>> {
    if is_websocket_upgrade(&req) {
        return handle_ws_upgrade(state, peer_addr, req).await;
    }

    let path = req.uri().path();
    let method = req.method();

    if path == "/healthz" {
        return text_response(StatusCode::OK, "ok");
    }

    if path == "/metrics" {
        if state.config.metrics_token.is_empty() {
            return text_response(StatusCode::NOT_FOUND, "Not Found");
        }
        let auth = req
            .headers()
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok());
        if !metrics_authorized(auth, &state.config.metrics_token) {
            return Response::builder()
                .status(StatusCode::UNAUTHORIZED)
                .header(header::CONTENT_TYPE, "text/plain")
                .header(header::WWW_AUTHENTICATE, "Bearer")
                .body(Full::new(Bytes::from_static(b"Unauthorized")))
                .unwrap();
        }
        if method != Method::GET && method != Method::HEAD {
            return Response::builder()
                .status(StatusCode::METHOD_NOT_ALLOWED)
                .header(header::ALLOW, "GET, HEAD")
                .body(Full::new(Bytes::new()))
                .unwrap();
        }
        let snap = MetricsSnapshot {
            open_connections: state.open_connections.load(Ordering::Relaxed),
            pending_upgrades: state.pending_upgrades.load(Ordering::Relaxed),
            loaded_rooms: state.store.loaded_rooms_count().await,
            stored_bytes: state.store.total_bytes(),
            data_dir: state.config.data_dir.clone(),
            max_total_bytes: state.config.max_total_bytes,
            max_connections: state.config.max_connections,
        };
        let body = state.metrics.render(snap).await;
        let payload = if method == Method::HEAD {
            Bytes::new()
        } else {
            Bytes::from(body)
        };
        return Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/plain; version=0.0.4; charset=utf-8")
            .header(header::CACHE_CONTROL, "no-store")
            .body(Full::new(payload))
            .unwrap();
    }

    if let Some(ref static_dir) = state.config.static_dir {
        if method == Method::GET || method == Method::HEAD {
            return http_static::serve_static(static_dir, method, path, req.headers()).await;
        }
    }

    text_response(StatusCode::NOT_FOUND, "Papyr relay")
}

async fn handle_ws_upgrade(
    state: Arc<SharedState>,
    peer_addr: SocketAddr,
    mut req: Request<Incoming>,
) -> Response<Full<Bytes>> {
    let ip = client_ip(&state.config, &req, peer_addr);
    let reject = |code: u16, reason: &'static str, tag: Option<&str>| {
        state.metrics.upgrade_rejected(code);
        let mut f = fields(&[
            ("event", Value::String("upgrade_rejected".into())),
            ("status", Value::from(code)),
            ("reason", Value::String(reason.into())),
        ]);
        if let Some(t) = tag {
            f.insert("room".into(), Value::String(t.into()));
        }
        if state.config.log_client_ip {
            f.insert("ip".into(), Value::String(ip.clone()));
        }
        if code >= 500 {
            state.logger.warn("upgrade rejected", f);
        } else {
            state.logger.info("upgrade rejected", f);
        }
        state.extensions.audit.record(AuditEvent {
            event: "upgrade_rejected",
            room_tag: tag.unwrap_or("").to_string(),
            status: Some(code),
            detail: Some(reason.to_string()),
        });
        let status = StatusCode::from_u16(code).unwrap_or(StatusCode::FORBIDDEN);
        Response::builder()
            .status(status)
            .header(header::CONNECTION, "close")
            .body(Full::new(Bytes::new()))
            .unwrap()
    };

    let path = req.uri().path().to_string();
    let Some(room_id) = path.strip_prefix("/rooms/").filter(|s| is_valid_id(s)) else {
        return reject(404, "not_found", None);
    };
    let room_id = room_id.to_string();
    let tag = room_tag(&room_id);

    let parsed_url = url::Url::parse(&format!(
        "http://x{}",
        req.uri().path_and_query().map(|p| p.as_str()).unwrap_or("")
    ));
    let query: HashMap<String, String> = parsed_url
        .map(|u| u.query_pairs().into_owned().collect())
        .unwrap_or_default();

    let token_param = query.get("t").map(String::as_str);
    if !state.config.access_token.is_empty()
        && !token_param.is_some_and(|t| constant_time_eq(t, &state.config.access_token))
    {
        return reject(401, "bad_token", Some(&tag));
    }

    let origin = req
        .headers()
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(String::from);
    if !state.config.allowed_origins.is_empty() {
        if let Some(ref orig) = origin {
            if !state.config.allowed_origins.iter().any(|o| o == orig) {
                return reject(403, "origin", Some(&tag));
            }
        }
    }

    let mut permit = match state.try_acquire_conn(ip.clone()) {
        Ok(p) => p,
        Err((code, reason)) => return reject(code, reason, Some(&tag)),
    };

    let pk = query.get("pk").map(String::as_str).unwrap_or("");
    let auth_mode = if let Some(verify_key) = verify_key_for_room_v1(&room_id, pk) {
        RoomAuthMode::LegacyV1 { verify_key }
    } else if let Some((owner_key, owner_id)) = member_room_key(&room_id, pk) {
        RoomAuthMode::MemberV2 {
            owner_key,
            owner_id,
        }
    } else {
        return reject(403, "bad_key", Some(&tag));
    };

    let is_member_room = matches!(auth_mode, RoomAuthMode::MemberV2 { .. });
    if let Err(rej) = state.extensions.auth.authorize_upgrade(&UpgradeContext {
        room_id: &room_id,
        client_ip: &ip,
        origin: origin.as_deref(),
        access_token: token_param,
        is_member_room,
    }) {
        return reject(rej.status, rej.reason, Some(&tag));
    }

    let room: Arc<Room> = match state.store.open(&room_id).await {
        Ok(r) => r,
        Err(e) => {
            state.logger.error(
                "upgrade failed",
                fields(&[
                    ("event", Value::String("upgrade_error".into())),
                    ("room", Value::String(tag.clone())),
                    ("err", Value::String(e.to_string())),
                ]),
            );
            return reject(500, "error", Some(&tag));
        }
    };

    let max_peers = state.extensions.quota.max_peers_per_room(&room_id);
    let room_full = {
        let guard = room.inner.lock().await;
        guard.peers.len() >= max_peers
    };
    if room_full {
        state.store.abandon(&room).await;
        return reject(503, "room_full", Some(&tag));
    }

    let Some(ws_key) = req
        .headers()
        .get(header::SEC_WEBSOCKET_KEY)
        .and_then(|v| v.to_str().ok())
        .map(String::from)
    else {
        state.store.abandon(&room).await;
        return reject(400, "bad_websocket_key", Some(&tag));
    };
    let accept = derive_accept_key(ws_key.as_bytes());
    let on_upgrade = hyper::upgrade::on(&mut req);

    let ws_config = WebSocketConfig::default()
        .max_message_size(Some(state.config.max_snapshot_bytes))
        .max_frame_size(Some(state.config.max_snapshot_bytes));

    let session_ctx = SessionContext {
        config: state.config.clone(),
        store: state.store.clone(),
        metrics: state.metrics.clone(),
        logger: state.logger.clone(),
        audit: state.extensions.audit.clone(),
    };
    let abandon_store = state.store.clone();

    tokio::spawn(async move {
        match on_upgrade.await {
            Ok(upgraded) => {
                permit.mark_open();
                let ws_stream =
                    WebSocketStream::from_raw_socket(TokioIo::new(upgraded), Role::Server, Some(ws_config))
                        .await;
                run_ws_session(ws_stream, room, auth_mode, session_ctx).await;
                drop(permit);
            }
            Err(_) => {
                abandon_store.abandon(&room).await;
                drop(permit);
            }
        }
    });

    Response::builder()
        .status(StatusCode::SWITCHING_PROTOCOLS)
        .header(header::UPGRADE, "websocket")
        .header(header::CONNECTION, "Upgrade")
        .header(header::SEC_WEBSOCKET_ACCEPT, accept)
        .body(Full::new(Bytes::new()))
        .unwrap()
}

/// Self-contained HTTP `/healthz` probe used by the distroless Docker
/// `HEALTHCHECK` (`papyr-relay --healthcheck`) so the container needs no shell
/// or curl/node binary.
pub fn run_healthcheck() -> bool {
    use std::io::{Read, Write};
    use std::net::TcpStream;
    use std::time::Duration;

    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(8787);
    let addr = format!("127.0.0.1:{port}");
    let Ok(mut stream) = TcpStream::connect_timeout(
        &addr.parse().unwrap(),
        Duration::from_secs(2),
    ) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    if stream
        .write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .is_err()
    {
        return false;
    }
    let mut buf = [0u8; 64];
    let Ok(n) = stream.read(&mut buf) else {
        return false;
    };
    let head = std::str::from_utf8(&buf[..n]).unwrap_or("");
    head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200")
}
