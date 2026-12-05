//! WebSocket session handlers for v1 capability rooms and v2 member rooms (#4).

use crate::config::Config;
use crate::hooks::{AuditEvent, AuditSink};
use crate::log::{fields, Logger};
use crate::metrics::Metrics;
use crate::store::{OutboundMsg, PeerMember, PeerSender, Room, RoomInner, RoomPeer, RoomStore, StoreError};
use ed25519_dalek::VerifyingKey;
use futures_util::{SinkExt, StreamExt};
use papyr_core::p2p::{
    admit_member, check_auth_v2, check_frame_v1, check_list_v2, check_member_frame_v2,
    check_proof_v1, current_role, encode_members_message, room_tag, server_header, with_binding,
    AdmissionResult, CheckedV1Frame, CheckedV2Frame, DeniedCode, MemberRole, RejectCode,
    FRAME_VERSION_2, KIND_AUTH, KIND_AWARENESS, KIND_LIST, KIND_PROOF, KIND_SNAPSHOT,
    NONCE_BYTES, S_ACK, S_AWARENESS, S_CHALLENGE, S_DENIED, S_ENTRY, S_REJECT, S_SNAPSHOT,
    S_SYNCED,
};
use rand::RngCore;
use serde_json::Value;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, Message};
use tokio_tungstenite::WebSocketStream;

static PEER_ID_SEQ: AtomicU64 = AtomicU64::new(1);

const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(30);

/// Token bucket rate limiter: `rate` messages/sec, burst of `2 * rate`.
struct RateLimiter {
    rate: f64,
    tokens: f64,
    last: Instant,
}

impl RateLimiter {
    fn new(rate: u64) -> Self {
        let r = rate as f64;
        Self {
            rate: r,
            tokens: r * 2.0,
            last: Instant::now(),
        }
    }

    fn allow(&mut self) -> bool {
        if self.rate <= 0.0 {
            return true;
        }
        let now = Instant::now();
        let elapsed = now.duration_since(self.last).as_secs_f64();
        self.tokens = (self.rate * 2.0).min(self.tokens + elapsed * self.rate);
        self.last = now;
        if self.tokens < 1.0 {
            return false;
        }
        self.tokens -= 1.0;
        true
    }
}

pub enum RoomAuthMode {
    LegacyV1 {
        verify_key: VerifyingKey,
    },
    MemberV2 {
        owner_key: VerifyingKey,
        owner_id: String,
    },
}

pub struct SessionContext {
    pub config: Arc<Config>,
    pub store: Arc<RoomStore>,
    pub metrics: Arc<Metrics>,
    pub logger: Logger,
    pub audit: Arc<dyn AuditSink>,
}

fn make_nonce() -> [u8; NONCE_BYTES] {
    let mut nonce = [0u8; NONCE_BYTES];
    rand::thread_rng().fill_bytes(&mut nonce);
    nonce
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn encode_with_header(msg_type: u8, n: u32, payload: &[u8]) -> Arc<Vec<u8>> {
    let hdr = server_header(msg_type, n);
    let mut out = Vec::with_capacity(5 + payload.len());
    out.extend_from_slice(&hdr);
    out.extend_from_slice(payload);
    Arc::new(out)
}

fn encode_synced(base: u32, head: u32) -> Arc<Vec<u8>> {
    let mut out = Vec::with_capacity(9);
    out.extend_from_slice(&server_header(S_SYNCED, base));
    out.extend_from_slice(&head.to_be_bytes());
    Arc::new(out)
}

fn encode_ack(n: u32) -> Arc<Vec<u8>> {
    Arc::new(server_header(S_ACK, n).to_vec())
}

fn encode_reject(code: RejectCode) -> Arc<Vec<u8>> {
    Arc::new(vec![S_REJECT, code.as_u8()])
}

fn encode_denied(code: DeniedCode) -> Arc<Vec<u8>> {
    Arc::new(vec![S_DENIED, code.as_u8()])
}

fn encode_challenge(nonce: &[u8; NONCE_BYTES]) -> Arc<Vec<u8>> {
    let mut out = Vec::with_capacity(1 + NONCE_BYTES);
    out.push(S_CHALLENGE);
    out.extend_from_slice(nonce);
    Arc::new(out)
}

fn encode_awareness(frame: &[u8]) -> Arc<Vec<u8>> {
    let mut out = Vec::with_capacity(1 + frame.len());
    out.push(S_AWARENESS);
    out.extend_from_slice(frame);
    Arc::new(out)
}

fn replay_room(guard: &RoomInner, sender: &PeerSender) {
    if let Some(ref snap) = guard.snapshot {
        sender.push(encode_with_header(S_SNAPSHOT, guard.base, snap), false);
    }
    for (i, entry) in guard.entries.iter().enumerate() {
        let seq = guard.base.saturating_add(i as u32);
        sender.push(encode_with_header(S_ENTRY, seq, entry), false);
    }
    sender.push(encode_synced(guard.base, guard.head()), false);
}

async fn store_doc_frame(
    guard: &mut RoomInner,
    peer_id: u64,
    is_update: bool,
    up_to: u32,
    frame: Vec<u8>,
    sender: &PeerSender,
    metrics: &Metrics,
) -> Result<(), ()> {
    if is_update {
        match guard.append(frame).await {
            Ok((seq, stored)) => {
                sender.push(encode_ack(seq), false);
                let msg = encode_with_header(S_ENTRY, seq, &stored);
                guard.broadcast(Some(peer_id), msg, false);
                Ok(())
            }
            Err(StoreError::RoomFull) => {
                metrics.frame_rejected(RejectCode::RoomFull);
                sender.push(encode_reject(RejectCode::RoomFull), false);
                Ok(())
            }
            Err(_) => Err(()),
        }
    } else {
        match guard.compact(up_to, frame).await {
            Ok(()) => {
                sender.push(encode_ack(up_to), false);
                Ok(())
            }
            Err(StoreError::StaleSnapshot) => {
                metrics.frame_rejected(RejectCode::StaleSnapshot);
                sender.push(encode_reject(RejectCode::StaleSnapshot), false);
                Ok(())
            }
            Err(StoreError::RoomFull) => {
                metrics.frame_rejected(RejectCode::RoomFull);
                sender.push(encode_reject(RejectCode::RoomFull), false);
                Ok(())
            }
            Err(_) => Err(()),
        }
    }
}

fn enforce_membership(guard: &mut RoomInner, owner_id: &str) {
    let list_msg = Arc::new(encode_members_message(&guard.membership));
    let mut to_remove = Vec::new();
    for (&pid, peer) in guard.peers.iter_mut() {
        let Some(ref mut member) = peer.member else {
            continue;
        };
        match current_role(&guard.membership, owner_id, &member.id) {
            None => {
                peer.revoked.store(true, Ordering::SeqCst);
                peer.sender.push(encode_denied(DeniedCode::Removed), false);
                peer.sender.push_close(4403, "removed");
                to_remove.push(pid);
            }
            Some(role) => {
                member.role = role;
                peer.sender.push(list_msg.clone(), false);
            }
        }
    }
    for pid in to_remove {
        guard.peers.remove(&pid);
    }
}

/// Runs a single upgraded WebSocket connection until close or termination.
pub async fn run_ws_session<S>(
    ws: WebSocketStream<S>,
    room: Arc<Room>,
    mode: RoomAuthMode,
    ctx: SessionContext,
) where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    ctx.metrics.connection_accepted();
    let tag = room_tag(&room.room_id);
    let is_member = matches!(mode, RoomAuthMode::MemberV2 { .. });
    ctx.logger.debug(
        "connection opened",
        fields(&[
            ("event", Value::String("connection_open".into())),
            ("room", Value::String(tag.clone())),
            ("members", Value::Bool(is_member)),
        ]),
    );
    ctx.audit.record(AuditEvent {
        event: "connection_open",
        room_tag: tag.clone(),
        status: None,
        detail: None,
    });

    let peer_id = PEER_ID_SEQ.fetch_add(1, Ordering::Relaxed);
    let (sender, mut rx) = PeerSender::new(ctx.config.max_backlog_bytes, ctx.metrics.clone());
    let queued_counter = sender.queued_bytes_counter();
    let revoked = Arc::new(AtomicBool::new(false));
    let alive = Arc::new(AtomicBool::new(true));

    let (mut ws_sink, mut ws_stream) = ws.split();
    let (ping_tx, mut ping_rx) = mpsc::channel::<()>(2);

    let send_stall = Duration::from_millis(ctx.config.send_stall_ms);
    let writer_metrics = ctx.metrics.clone();
    let writer_sender = sender.clone();

    let writer_task = tokio::spawn(async move {
        loop {
            tokio::select! {
                biased;
                maybe_msg = rx.recv() => {
                    let Some(msg) = maybe_msg else { break; };
                    match msg {
                        OutboundMsg::Binary(bytes) => {
                            let len = bytes.len();
                            writer_metrics.bytes_sent(len);
                            let send_res = tokio::time::timeout(
                                send_stall,
                                ws_sink.send(Message::Binary((*bytes).clone().into())),
                            ).await;
                            queued_counter.fetch_sub(len, Ordering::SeqCst);
                            match send_res {
                                Ok(Ok(())) => {}
                                Ok(Err(_)) => break,
                                Err(_) => {
                                    writer_metrics.terminated("stall");
                                    writer_sender.mark_closed();
                                    break;
                                }
                            }
                        }
                        OutboundMsg::Close { code, reason } => {
                            let frame = CloseFrame {
                                code: CloseCode::Library(code),
                                reason: reason.into(),
                            };
                            let _ = tokio::time::timeout(
                                Duration::from_secs(2),
                                ws_sink.send(Message::Close(Some(frame))),
                            ).await;
                            break;
                        }
                        OutboundMsg::Terminate => {
                            break;
                        }
                    }
                }
                Some(()) = ping_rx.recv() => {
                    let res = tokio::time::timeout(
                        send_stall,
                        ws_sink.send(Message::Ping(Vec::new().into())),
                    ).await;
                    if !matches!(res, Ok(Ok(()))) {
                        break;
                    }
                }
            }
        }
        writer_sender.mark_closed();
    });

    // Heartbeat timer: ping every 30s, terminate if no pong since last tick.
    let hb_alive = alive.clone();
    let hb_sender = sender.clone();
    let hb_metrics = ctx.metrics.clone();
    let heartbeat_task = tokio::spawn(async move {
        let mut interval = tokio::time::interval(HEARTBEAT_INTERVAL);
        interval.tick().await; // consume immediate first tick
        loop {
            interval.tick().await;
            if !hb_alive.swap(false, Ordering::SeqCst) {
                hb_metrics.terminated("heartbeat");
                hb_sender.terminate();
                break;
            }
            if ping_tx.try_send(()).is_err() {
                break;
            }
        }
    });

    let nonce = make_nonce();
    sender.push(encode_challenge(&nonce), false);

    match mode {
        RoomAuthMode::LegacyV1 { verify_key } => {
            run_v1_loop(
                &mut ws_stream,
                &room,
                peer_id,
                verify_key,
                nonce,
                &sender,
                &alive,
                &ctx,
                &tag,
            )
            .await;
        }
        RoomAuthMode::MemberV2 {
            owner_key,
            owner_id,
        } => {
            run_v2_loop(
                &mut ws_stream,
                &room,
                peer_id,
                owner_key,
                owner_id,
                nonce,
                &sender,
                &revoked,
                &alive,
                &ctx,
                &tag,
            )
            .await;
        }
    }

    heartbeat_task.abort();
    sender.mark_closed();
    let _ = tokio::time::timeout(Duration::from_secs(2), writer_task).await;

    ctx.logger.debug(
        "connection closed",
        fields(&[
            ("event", Value::String("connection_close".into())),
            ("room", Value::String(tag)),
        ]),
    );
    ctx.store.maybe_unload(&room).await;
}

#[allow(clippy::too_many_arguments)]
async fn run_v1_loop<S>(
    ws_stream: &mut futures_util::stream::SplitStream<WebSocketStream<S>>,
    room: &Arc<Room>,
    peer_id: u64,
    verify_key: VerifyingKey,
    nonce: [u8; NONCE_BYTES],
    sender: &PeerSender,
    alive: &Arc<AtomicBool>,
    ctx: &SessionContext,
    tag: &str,
) where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let mut limiter = RateLimiter::new(ctx.config.messages_per_second);
    let mut writer = false;
    let mut proof_seen = false;

    // Replay & register peer inside room mutex (total order with appends).
    {
        let mut guard = room.inner.lock().await;
        replay_room(&guard, sender);
        guard.joining = guard.joining.saturating_sub(1);
        if !sender.is_closed() {
            guard.peers.insert(
                peer_id,
                RoomPeer {
                    id: peer_id,
                    sender: sender.clone(),
                    member: None,
                    revoked: Arc::new(AtomicBool::new(false)),
                },
            );
        }
    }

    while let Some(next_msg) = ws_stream.next().await {
        let msg = match next_msg {
            Ok(m) => m,
            Err(_) => break,
        };
        match msg {
            Message::Pong(_) => {
                alive.store(true, Ordering::SeqCst);
                continue;
            }
            Message::Ping(_) => {
                alive.store(true, Ordering::SeqCst);
                continue;
            }
            Message::Close(_) => break,
            Message::Binary(data) => {
                alive.store(true, Ordering::SeqCst);
                let frame = data.to_vec();
                let kind = frame.get(1).copied();
                ctx.metrics.frame_received(kind, frame.len());

                if kind == Some(KIND_PROOF) {
                    if proof_seen {
                        continue;
                    }
                    proof_seen = true;
                    writer = check_proof_v1(&room.room_id, &verify_key, &nonce, &frame);
                    continue;
                }

                let reject = |code: RejectCode| {
                    ctx.metrics.frame_rejected(code);
                    if kind != Some(KIND_AWARENESS) {
                        sender.push(encode_reject(code), false);
                    }
                };

                if !limiter.allow() {
                    let _guard = room.inner.lock().await;
                    reject(RejectCode::RateLimited);
                    continue;
                }

                let limit = match kind {
                    Some(KIND_AWARENESS) => ctx.config.max_awareness_bytes,
                    Some(KIND_SNAPSHOT) => ctx.config.max_snapshot_bytes,
                    _ => ctx.config.max_update_bytes,
                };
                if frame.len() > limit {
                    let _guard = room.inner.lock().await;
                    reject(RejectCode::TooLarge);
                    continue;
                }

                let mut guard = room.inner.lock().await;
                let checked = match check_frame_v1(&room.room_id, &verify_key, &frame) {
                    Ok(c) => c,
                    Err(code) => {
                        reject(code);
                        continue;
                    }
                };

                match checked {
                    CheckedV1Frame::Awareness => {
                        guard.broadcast(Some(peer_id), encode_awareness(&frame), true);
                    }
                    CheckedV1Frame::Update => {
                        if !writer {
                            reject(RejectCode::NotEditor);
                            continue;
                        }
                        if store_doc_frame(
                            &mut guard,
                            peer_id,
                            true,
                            0,
                            frame,
                            sender,
                            &ctx.metrics,
                        )
                        .await
                        .is_err()
                        {
                            ctx.logger.error(
                                "frame handling failed",
                                fields(&[
                                    ("event", Value::String("frame_error".into())),
                                    ("room", Value::String(tag.into())),
                                ]),
                            );
                            reject(RejectCode::Malformed);
                        }
                    }
                    CheckedV1Frame::Snapshot { up_to } => {
                        if !writer {
                            reject(RejectCode::NotEditor);
                            continue;
                        }
                        if store_doc_frame(
                            &mut guard,
                            peer_id,
                            false,
                            up_to,
                            frame,
                            sender,
                            &ctx.metrics,
                        )
                        .await
                        .is_err()
                        {
                            reject(RejectCode::Malformed);
                        }
                    }
                }
            }
            _ => {}
        }
    }

    let mut guard = room.inner.lock().await;
    guard.peers.remove(&peer_id);
}

#[allow(clippy::too_many_arguments)]
async fn run_v2_loop<S>(
    ws_stream: &mut futures_util::stream::SplitStream<WebSocketStream<S>>,
    room: &Arc<Room>,
    peer_id: u64,
    owner_key: VerifyingKey,
    owner_id: String,
    nonce: [u8; NONCE_BYTES],
    sender: &PeerSender,
    revoked: &Arc<AtomicBool>,
    alive: &Arc<AtomicBool>,
    ctx: &SessionContext,
    tag: &str,
) where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let mut limiter = RateLimiter::new(ctx.config.messages_per_second);
    let mut admitted = false;
    let mut auth_seen = false;
    let mut joining = true;
    let auth_deadline = tokio::time::Instant::now() + Duration::from_millis(ctx.config.auth_timeout_ms);

    let deny = |code: DeniedCode| {
        sender.push(encode_denied(code), false);
        sender.push_close(4403, "denied");
    };

    loop {
        if revoked.load(Ordering::SeqCst) || sender.is_closed() {
            break;
        }
        let next_msg = if !admitted {
            match tokio::time::timeout_at(auth_deadline, ws_stream.next()).await {
                Ok(m) => m,
                Err(_) => {
                    deny(DeniedCode::Timeout);
                    break;
                }
            }
        } else {
            ws_stream.next().await
        };

        let Some(Ok(msg)) = next_msg else { break };
        match msg {
            Message::Pong(_) | Message::Ping(_) => {
                alive.store(true, Ordering::SeqCst);
                continue;
            }
            Message::Close(_) => break,
            Message::Binary(data) => {
                alive.store(true, Ordering::SeqCst);
                if revoked.load(Ordering::SeqCst) {
                    break;
                }
                let frame = data.to_vec();
                let kind = frame.get(1).copied();
                ctx.metrics.frame_received(kind, frame.len());

                let reject = |code: RejectCode| {
                    ctx.metrics.frame_rejected(code);
                    if kind != Some(KIND_AWARENESS) {
                        sender.push(encode_reject(code), false);
                    }
                };

                if kind == Some(KIND_AUTH) && frame.first() == Some(&FRAME_VERSION_2) {
                    if auth_seen {
                        continue;
                    }
                    auth_seen = true;
                    let mut guard = room.inner.lock().await;
                    let Some(auth) = check_auth_v2(&room.room_id, &nonce, &frame) else {
                        deny(DeniedCode::BadAuth);
                        break;
                    };
                    match admit_member(&guard.membership, &room.room_id, &owner_id, &auth, now_ms()) {
                        AdmissionResult::Denied(code) => {
                            deny(code);
                            break;
                        }
                        AdmissionResult::Admitted { role, binding } => {
                            let took_invite = binding.is_some();
                            if let Some(b) = binding {
                                let next_state = with_binding(&guard.membership, b);
                                if guard.save_membership(next_state).await.is_err() {
                                    deny(DeniedCode::BadAuth);
                                    break;
                                }
                            }
                            admitted = true;
                            let members_msg = Arc::new(encode_members_message(&guard.membership));
                            sender.push(members_msg.clone(), false);
                            if took_invite {
                                guard.broadcast(Some(peer_id), members_msg, false);
                            }
                            replay_room(&guard, sender);
                            if joining {
                                joining = false;
                                guard.joining = guard.joining.saturating_sub(1);
                            }
                            if !sender.is_closed() {
                                guard.peers.insert(
                                    peer_id,
                                    RoomPeer {
                                        id: peer_id,
                                        sender: sender.clone(),
                                        member: Some(PeerMember {
                                            id: auth.who,
                                            role,
                                            verify_key: auth.verify_key,
                                        }),
                                        revoked: revoked.clone(),
                                    },
                                );
                            }
                        }
                    }
                    continue;
                }

                if !limiter.allow() {
                    let _guard = room.inner.lock().await;
                    reject(RejectCode::RateLimited);
                    continue;
                }
                if !admitted {
                    let _guard = room.inner.lock().await;
                    reject(RejectCode::NotEditor);
                    continue;
                }

                let limit = match kind {
                    Some(KIND_LIST) => ctx.config.max_list_bytes,
                    Some(KIND_AWARENESS) => ctx.config.max_awareness_bytes,
                    Some(KIND_SNAPSHOT) => ctx.config.max_snapshot_bytes,
                    _ => ctx.config.max_update_bytes,
                };
                if frame.len() > limit {
                    let _guard = room.inner.lock().await;
                    reject(RejectCode::TooLarge);
                    continue;
                }

                let mut guard = room.inner.lock().await;
                if revoked.load(Ordering::SeqCst) {
                    break;
                }
                let Some(member_snapshot) = guard
                    .peers
                    .get(&peer_id)
                    .and_then(|p| p.member.clone())
                else {
                    break;
                };

                if kind == Some(KIND_LIST) {
                    if member_snapshot.role != MemberRole::Owner {
                        reject(RejectCode::NotEditor);
                        continue;
                    }
                    let Some(list) = check_list_v2(&room.room_id, &owner_key, &frame) else {
                        reject(RejectCode::BadList);
                        continue;
                    };
                    if let Some(ref current) = guard.membership.list {
                        if list.version <= current.version || list.epoch < current.epoch {
                            reject(RejectCode::StaleList);
                            continue;
                        }
                    }
                    let version_u32 = list.version as u32;
                    let remaining_bindings = guard
                        .membership
                        .bindings
                        .iter()
                        .filter(|b| list.invites.iter().any(|i| i.id == b.invite))
                        .cloned()
                        .collect();
                    let next_membership = papyr_core::p2p::MembershipState {
                        list_frame: Some(frame),
                        list: Some(list),
                        bindings: remaining_bindings,
                        used: guard.membership.used.clone(),
                        bytes: guard.membership.bytes,
                    };
                    match guard.save_membership(next_membership).await {
                        Ok(()) => {
                            sender.push(encode_ack(version_u32), false);
                            enforce_membership(&mut guard, &owner_id);
                        }
                        Err(StoreError::RoomFull) => reject(RejectCode::RoomFull),
                        Err(_) => reject(RejectCode::Malformed),
                    }
                    continue;
                }

                let checked = match check_member_frame_v2(
                    &room.room_id,
                    &member_snapshot.verify_key,
                    &member_snapshot.id,
                    &frame,
                ) {
                    Ok(c) => c,
                    Err(code) => {
                        reject(code);
                        continue;
                    }
                };

                let Some(current_epoch) = guard.membership.list.as_ref().map(|l| l.epoch) else {
                    reject(RejectCode::BadList);
                    continue;
                };
                if checked.epoch() != current_epoch {
                    reject(RejectCode::StaleEpoch);
                    continue;
                }

                match checked {
                    CheckedV2Frame::Awareness { .. } => {
                        guard.broadcast(Some(peer_id), encode_awareness(&frame), true);
                    }
                    CheckedV2Frame::Update { .. } => {
                        if !member_snapshot.role.can_write() {
                            reject(RejectCode::NotEditor);
                            continue;
                        }
                        if store_doc_frame(
                            &mut guard,
                            peer_id,
                            true,
                            0,
                            frame,
                            sender,
                            &ctx.metrics,
                        )
                        .await
                        .is_err()
                        {
                            ctx.logger.error(
                                "frame handling failed",
                                fields(&[
                                    ("event", Value::String("frame_error".into())),
                                    ("room", Value::String(tag.into())),
                                ]),
                            );
                            reject(RejectCode::Malformed);
                        }
                    }
                    CheckedV2Frame::Snapshot { up_to, .. } => {
                        if !member_snapshot.role.can_write() {
                            reject(RejectCode::NotEditor);
                            continue;
                        }
                        if store_doc_frame(
                            &mut guard,
                            peer_id,
                            false,
                            up_to,
                            frame,
                            sender,
                            &ctx.metrics,
                        )
                        .await
                        .is_err()
                        {
                            reject(RejectCode::Malformed);
                        }
                    }
                }
            }
            _ => {}
        }
    }

    let mut guard = room.inner.lock().await;
    guard.peers.remove(&peer_id);
    if joining {
        guard.joining = guard.joining.saturating_sub(1);
    }
}
