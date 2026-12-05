//! Disk-backed ciphertext log storage and in-memory room registry (#4, #92, #107).
//!
//! Binary disk format is byte-for-byte compatible with `relay/store.mjs`:
//! - `<roomId>.snap`:    `[base u32 BE][snapshot frame]`
//! - `<roomId>.log`:     `[start u32 BE]` then `[len u32 BE][frame]...`
//! - `<roomId>.members`: JSON `{"list": "<base64url>|null", "bindings": [...], "used": [...]}`

use crate::hooks::QuotaPolicy;
use crate::log::{fields, Logger};
use crate::metrics::Metrics;
use papyr_core::p2p::{
    decode_membership_disk, encode_membership_disk, room_tag, MemberRole, MembershipState,
};
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::fs::{self, File, OpenOptions};
use tokio::io::AsyncWriteExt;
use tokio::sync::{mpsc, Mutex, OnceCell};

static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StoreError {
    RoomFull,
    StaleSnapshot,
    Io,
}

/// Messages queued to a peer's WebSocket writer task.
#[derive(Debug)]
pub enum OutboundMsg {
    Binary(Arc<Vec<u8>>),
    Close { code: u16, reason: &'static str },
    Terminate,
}

/// Bounded per-connection outbound queue handle shared with the room peer list.
#[derive(Clone)]
pub struct PeerSender {
    tx: mpsc::UnboundedSender<OutboundMsg>,
    queued_bytes: Arc<AtomicUsize>,
    closed: Arc<AtomicBool>,
    max_backlog_bytes: usize,
    metrics: Arc<Metrics>,
}

impl PeerSender {
    pub fn new(
        max_backlog_bytes: usize,
        metrics: Arc<Metrics>,
    ) -> (Self, mpsc::UnboundedReceiver<OutboundMsg>) {
        let (tx, rx) = mpsc::unbounded_channel();
        (
            Self {
                tx,
                queued_bytes: Arc::new(AtomicUsize::new(0)),
                closed: Arc::new(AtomicBool::new(false)),
                max_backlog_bytes,
                metrics,
            },
            rx,
        )
    }

    pub fn queued_bytes_counter(&self) -> Arc<AtomicUsize> {
        self.queued_bytes.clone()
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Relaxed)
    }

    pub fn mark_closed(&self) {
        self.closed.store(true, Ordering::SeqCst);
    }

    /// Queues a binary frame. If `optional` is true (awareness) and the peer
    /// already has queued frames waiting, the frame is skipped.
    pub fn push(&self, payload: Arc<Vec<u8>>, optional: bool) {
        if self.is_closed() {
            return;
        }
        let current = self.queued_bytes.load(Ordering::Relaxed);
        if optional && current > 0 {
            return;
        }
        let len = payload.len();
        let next = self.queued_bytes.fetch_add(len, Ordering::SeqCst) + len;
        if next > self.max_backlog_bytes {
            self.queued_bytes.fetch_sub(len, Ordering::SeqCst);
            if !self.closed.swap(true, Ordering::SeqCst) {
                self.metrics.terminated("backlog");
                let _ = self.tx.send(OutboundMsg::Terminate);
            }
            return;
        }
        if self.tx.send(OutboundMsg::Binary(payload)).is_err() {
            self.queued_bytes.fetch_sub(len, Ordering::SeqCst);
            self.closed.store(true, Ordering::SeqCst);
        }
    }

    pub fn push_vec(&self, payload: Vec<u8>, optional: bool) {
        self.push(Arc::new(payload), optional);
    }

    pub fn push_close(&self, code: u16, reason: &'static str) {
        let _ = self.tx.send(OutboundMsg::Close { code, reason });
        self.closed.store(true, Ordering::SeqCst);
    }

    pub fn terminate(&self) {
        if !self.closed.swap(true, Ordering::SeqCst) {
            let _ = self.tx.send(OutboundMsg::Terminate);
        }
    }
}

#[derive(Clone)]
pub struct PeerMember {
    pub id: String,
    pub role: MemberRole,
    pub verify_key: ed25519_dalek::VerifyingKey,
}

pub struct RoomPeer {
    pub id: u64,
    pub sender: PeerSender,
    pub member: Option<PeerMember>,
    pub revoked: Arc<AtomicBool>,
}

/// Mutable state of a loaded room, protected by a per-room `tokio::sync::Mutex`.
pub struct RoomInner {
    pub room_id: String,
    pub base: u32,
    pub snapshot: Option<Arc<Vec<u8>>>,
    pub entries: Vec<Arc<Vec<u8>>>,
    pub bytes: u64,
    pub peers: HashMap<u64, RoomPeer>,
    pub joining: usize,
    pub membership: MembershipState,
    log_file: Option<File>,
    data_dir: PathBuf,
    max_room_bytes: u64,
    total_bytes: Arc<AtomicU64>,
    max_total_bytes: u64,
    logger: Logger,
}

impl RoomInner {
    pub fn head(&self) -> u32 {
        self.base.saturating_add(self.entries.len() as u32)
    }

    fn file_path(&self, ext: &str) -> PathBuf {
        self.data_dir.join(format!("{}.{}", self.room_id, ext))
    }

    fn reserve_global(&self, n: u64) -> bool {
        let mut cur = self.total_bytes.load(Ordering::SeqCst);
        loop {
            let Some(next) = cur.checked_add(n) else {
                return false;
            };
            if next > self.max_total_bytes {
                return false;
            }
            match self.total_bytes.compare_exchange_weak(
                cur,
                next,
                Ordering::SeqCst,
                Ordering::SeqCst,
            ) {
                Ok(_) => return true,
                Err(actual) => cur = actual,
            }
        }
    }

    fn release_global(&self, n: u64) {
        let mut cur = self.total_bytes.load(Ordering::SeqCst);
        loop {
            let next = cur.saturating_sub(n);
            match self.total_bytes.compare_exchange_weak(
                cur,
                next,
                Ordering::SeqCst,
                Ordering::SeqCst,
            ) {
                Ok(_) => return,
                Err(actual) => cur = actual,
            }
        }
    }

    async fn close_log(&mut self) {
        if let Some(mut f) = self.log_file.take() {
            let _ = f.flush().await;
        }
    }

    async fn open_log(&mut self) -> std::io::Result<&mut File> {
        if self.log_file.is_none() {
            let path = self.file_path("log");
            let mut file = OpenOptions::new()
                .create(true)
                .append(true)
                .open(&path)
                .await?;
            let meta = file.metadata().await?;
            if meta.len() == 0 {
                file.write_all(&self.base.to_be_bytes()).await?;
            }
            self.log_file = Some(file);
        }
        Ok(self.log_file.as_mut().unwrap())
    }

    async fn load_from_disk(&mut self) -> std::io::Result<()> {
        // Load <roomId>.members
        let members_path = self.file_path("members");
        match fs::read_to_string(&members_path).await {
            Ok(text) => match decode_membership_disk(&text, &self.room_id) {
                Some(m) => self.membership = m,
                None => {
                    self.membership = MembershipState {
                        bytes: text.len(),
                        ..Default::default()
                    };
                    self.logger.warn(
                        "unreadable member list; the room admits only its owner until a new one arrives",
                        fields(&[
                            ("event", Value::String("member_list_unreadable".into())),
                            ("room", Value::String(room_tag(&self.room_id))),
                        ]),
                    );
                }
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                self.membership = MembershipState::default();
            }
            Err(e) => return Err(e),
        }

        // Load <roomId>.snap
        let mut snap_bytes: u64 = 0;
        match fs::read(self.file_path("snap")).await {
            Ok(snap) => {
                if snap.len() >= 4 {
                    self.base = u32::from_be_bytes([snap[0], snap[1], snap[2], snap[3]]);
                    let body = snap[4..].to_vec();
                    snap_bytes = body.len() as u64;
                    self.snapshot = Some(Arc::new(body));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }

        // Load <roomId>.log
        let mut clean = true;
        match fs::read(self.file_path("log")).await {
            Ok(log) if log.len() >= 4 => {
                let start = u32::from_be_bytes([log[0], log[1], log[2], log[3]]);
                let mut at = 4usize;
                let mut seq = start;
                while at + 4 <= log.len() {
                    let len =
                        u32::from_be_bytes([log[at], log[at + 1], log[at + 2], log[at + 3]])
                            as usize;
                    if at + 4 + len > log.len() {
                        break; // torn final append
                    }
                    let entry = log[at + 4..at + 4 + len].to_vec();
                    if seq >= self.base {
                        self.entries.push(Arc::new(entry));
                    }
                    at += 4 + len;
                    seq = seq.saturating_add(1);
                }
                if at != log.len() {
                    clean = false;
                }
                if start > self.base {
                    self.logger.warn(
                        "room log does not follow its snapshot; dropping log",
                        fields(&[
                            ("event", Value::String("room_log_dropped".into())),
                            ("room", Value::String(room_tag(&self.room_id))),
                            ("start", Value::from(start)),
                            ("base", Value::from(self.base)),
                        ]),
                    );
                    self.entries.clear();
                    clean = false;
                } else if start < self.base {
                    clean = false;
                }
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }

        if !clean {
            self.close_log().await;
            let encoded = encode_log(self.base, &self.entries);
            write_atomic(&self.file_path("log"), &encoded).await?;
        }

        let entries_bytes: u64 = self.entries.iter().map(|e| e.len() as u64).sum();
        self.bytes = snap_bytes + entries_bytes;
        Ok(())
    }

    /// Replaces `<roomId>.members` atomically within global storage cap.
    pub async fn save_membership(&mut self, mut next: MembershipState) -> Result<(), StoreError> {
        let data = encode_membership_disk(&next);
        let new_len = data.len();
        let old_len = self.membership.bytes;
        if new_len > old_len && !self.reserve_global((new_len - old_len) as u64) {
            return Err(StoreError::RoomFull);
        }
        if let Err(e) = write_atomic(&self.file_path("members"), &data).await {
            if new_len > old_len {
                self.release_global((new_len - old_len) as u64);
            }
            self.logger.error(
                "failed to save member list",
                fields(&[
                    ("event", Value::String("store_error".into())),
                    ("room", Value::String(room_tag(&self.room_id))),
                    ("err", Value::String(e.to_string())),
                ]),
            );
            return Err(StoreError::Io);
        }
        if new_len < old_len {
            self.release_global((old_len - new_len) as u64);
        }
        next.bytes = new_len;
        self.membership = next;
        Ok(())
    }

    /// Appends a verified update frame and returns `(seq, shared_frame)`.
    pub async fn append(&mut self, frame: Vec<u8>) -> Result<(u32, Arc<Vec<u8>>), StoreError> {
        let len = frame.len() as u64;
        if self.bytes.saturating_add(len) > self.max_room_bytes {
            return Err(StoreError::RoomFull);
        }
        if !self.reserve_global(len) {
            return Err(StoreError::RoomFull);
        }
        let mut record = Vec::with_capacity(4 + frame.len());
        record.extend_from_slice(&(frame.len() as u32).to_be_bytes());
        record.extend_from_slice(&frame);

        let write_res = async {
            let log = self.open_log().await?;
            log.write_all(&record).await?;
            Ok::<(), std::io::Error>(())
        }
        .await;

        if let Err(e) = write_res {
            self.release_global(len);
            self.logger.error(
                "failed to append room log",
                fields(&[
                    ("event", Value::String("store_error".into())),
                    ("room", Value::String(room_tag(&self.room_id))),
                    ("err", Value::String(e.to_string())),
                ]),
            );
            return Err(StoreError::Io);
        }

        let seq = self.head();
        let shared = Arc::new(frame);
        self.entries.push(shared.clone());
        self.bytes = self.bytes.saturating_add(len);
        Ok((seq, shared))
    }

    /// Replaces the log prefix below `up_to` with a verified snapshot frame.
    pub async fn compact(&mut self, up_to: u32, frame: Vec<u8>) -> Result<(), StoreError> {
        if up_to <= self.base || up_to > self.head() {
            return Err(StoreError::StaleSnapshot);
        }
        let drop_count = (up_to - self.base) as usize;
        let remaining: Vec<Arc<Vec<u8>>> = self.entries[drop_count..].to_vec();
        let before = self.bytes;
        let remaining_bytes: u64 = remaining.iter().map(|e| e.len() as u64).sum();
        let after = (frame.len() as u64).saturating_add(remaining_bytes);

        if after > before && after > self.max_room_bytes {
            return Err(StoreError::RoomFull);
        }
        if after > before && !self.reserve_global(after - before) {
            return Err(StoreError::RoomFull);
        }

        let mut snap_buf = Vec::with_capacity(4 + frame.len());
        snap_buf.extend_from_slice(&up_to.to_be_bytes());
        snap_buf.extend_from_slice(&frame);

        let persist_res = async {
            write_atomic(&self.file_path("snap"), &snap_buf).await?;
            // Close before replacing on Windows so rename succeeds.
            self.close_log().await;
            let log_buf = encode_log(up_to, &remaining);
            write_atomic(&self.file_path("log"), &log_buf).await?;
            Ok::<(), std::io::Error>(())
        }
        .await;

        if let Err(e) = persist_res {
            if after > before {
                self.release_global(after - before);
            }
            self.logger.error(
                "failed to compact room",
                fields(&[
                    ("event", Value::String("store_error".into())),
                    ("room", Value::String(room_tag(&self.room_id))),
                    ("err", Value::String(e.to_string())),
                ]),
            );
            return Err(StoreError::Io);
        }

        self.base = up_to;
        self.snapshot = Some(Arc::new(frame));
        self.entries = remaining;
        self.bytes = after;
        if after < before {
            self.release_global(before - after);
        }
        Ok(())
    }

    pub fn broadcast(&self, except_peer_id: Option<u64>, payload: Arc<Vec<u8>>, optional: bool) {
        for peer in self.peers.values() {
            if Some(peer.id) == except_peer_id || peer.sender.is_closed() {
                continue;
            }
            peer.sender.push(payload.clone(), optional);
        }
    }
}

pub struct Room {
    pub room_id: String,
    pub inner: Mutex<RoomInner>,
}

struct RoomSlot {
    cell: OnceCell<Arc<Room>>,
}

pub struct RoomStore {
    data_dir: PathBuf,
    quota: Arc<dyn QuotaPolicy>,
    max_total_bytes: u64,
    total_bytes: Arc<AtomicU64>,
    rooms: Mutex<HashMap<String, Arc<RoomSlot>>>,
    logger: Logger,
}

impl RoomStore {
    pub fn new(
        data_dir: PathBuf,
        quota: Arc<dyn QuotaPolicy>,
        max_total_bytes: u64,
        logger: Logger,
    ) -> Self {
        Self {
            data_dir,
            quota,
            max_total_bytes,
            total_bytes: Arc::new(AtomicU64::new(0)),
            rooms: Mutex::new(HashMap::new()),
            logger,
        }
    }

    /// Creates `data_dir` if absent and totals all existing `.snap`/`.log`/`.members` files.
    pub async fn init(&self) -> std::io::Result<()> {
        fs::create_dir_all(&self.data_dir).await?;
        let mut total: u64 = 0;
        let mut entries = fs::read_dir(&self.data_dir).await?;
        while let Some(entry) = entries.next_entry().await? {
            let name = entry.file_name();
            let s = name.to_string_lossy();
            if s.ends_with(".snap") || s.ends_with(".log") || s.ends_with(".members") {
                if let Ok(meta) = entry.metadata().await {
                    total = total.saturating_add(meta.len());
                }
            }
        }
        self.total_bytes.store(total, Ordering::SeqCst);
        Ok(())
    }

    pub fn total_bytes(&self) -> u64 {
        self.total_bytes.load(Ordering::Relaxed)
    }

    pub async fn loaded_rooms_count(&self) -> usize {
        self.rooms.lock().await.len()
    }

    /// Loads or retrieves a room, incrementing `joining` so it cannot be
    /// unloaded before the peer finishes connecting.
    pub async fn open(&self, room_id: &str) -> std::io::Result<Arc<Room>> {
        let slot = {
            let mut map = self.rooms.lock().await;
            map.entry(room_id.to_string())
                .or_insert_with(|| Arc::new(RoomSlot { cell: OnceCell::new() }))
                .clone()
        };

        let room_res = slot
            .cell
            .get_or_try_init(|| async {
                let mut inner = RoomInner {
                    room_id: room_id.to_string(),
                    base: 0,
                    snapshot: None,
                    entries: Vec::new(),
                    bytes: 0,
                    peers: HashMap::new(),
                    joining: 0,
                    membership: MembershipState::default(),
                    log_file: None,
                    data_dir: self.data_dir.clone(),
                    max_room_bytes: self.quota.max_room_bytes(room_id),
                    total_bytes: self.total_bytes.clone(),
                    max_total_bytes: self.max_total_bytes,
                    logger: self.logger.clone(),
                };
                inner.load_from_disk().await?;
                Ok::<Arc<Room>, std::io::Error>(Arc::new(Room {
                    room_id: room_id.to_string(),
                    inner: Mutex::new(inner),
                }))
            })
            .await;

        let room = match room_res {
            Ok(r) => r.clone(),
            Err(e) => {
                let mut map = self.rooms.lock().await;
                if let Some(cur) = map.get(room_id) {
                    if Arc::ptr_eq(cur, &slot) {
                        map.remove(room_id);
                    }
                }
                return Err(e);
            }
        };

        {
            let mut guard = room.inner.lock().await;
            guard.joining += 1;
        }
        Ok(room)
    }

    pub async fn abandon(&self, room: &Arc<Room>) {
        {
            let mut guard = room.inner.lock().await;
            guard.joining = guard.joining.saturating_sub(1);
        }
        self.maybe_unload(room).await;
    }

    pub async fn maybe_unload(&self, room: &Arc<Room>) {
        let mut map = self.rooms.lock().await;
        let mut guard = room.inner.lock().await;
        if guard.peers.is_empty() && guard.joining == 0 {
            if let Some(slot) = map.get(&room.room_id) {
                if let Some(existing) = slot.cell.get() {
                    if Arc::ptr_eq(existing, room) {
                        map.remove(&room.room_id);
                    }
                }
            }
            guard.close_log().await;
        }
    }

    pub async fn close(&self) {
        let slots: Vec<Arc<RoomSlot>> = {
            let mut map = self.rooms.lock().await;
            map.drain().map(|(_, v)| v).collect()
        };
        for slot in slots {
            if let Some(room) = slot.cell.get() {
                let mut guard = room.inner.lock().await;
                for peer in guard.peers.values() {
                    peer.sender.terminate();
                }
                guard.peers.clear();
                guard.close_log().await;
            }
        }
    }
}

fn encode_log(start: u32, entries: &[Arc<Vec<u8>>]) -> Vec<u8> {
    let total: usize = 4 + entries.iter().map(|e| 4 + e.len()).sum::<usize>();
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(&start.to_be_bytes());
    for e in entries {
        out.extend_from_slice(&(e.len() as u32).to_be_bytes());
        out.extend_from_slice(e);
    }
    out
}

async fn write_atomic(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = PathBuf::from(format!("{}.{}.{}.tmp", path.display(), std::process::id(), seq));
    fs::write(&tmp, data).await?;
    match fs::rename(&tmp, path).await {
        Ok(()) => Ok(()),
        Err(e) => {
            let _ = fs::remove_file(&tmp).await;
            Err(e)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hooks::StaticQuotaPolicy;
    use crate::log::LogLevel;

    fn temp_dir(name: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!(
            "papyr-relay-store-{}-{}",
            name,
            TMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&p);
        p
    }

    #[tokio::test]
    async fn append_compact_reload_and_torn_tail_recovery() {
        let dir = temp_dir("recover");
        let quota = Arc::new(StaticQuotaPolicy {
            max_room_bytes: 1024 * 1024,
            max_peers_per_room: 64,
        });
        let log = Logger::new(LogLevel::Silent, vec![]);
        let store = RoomStore::new(dir.clone(), quota.clone(), 4 * 1024 * 1024, log.clone());
        store.init().await.unwrap();

        let room_id = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        let room = store.open(room_id).await.unwrap();
        {
            let mut g = room.inner.lock().await;
            assert_eq!(g.append(b"frame0".to_vec()).await.unwrap().0, 0);
            assert_eq!(g.append(b"frame1".to_vec()).await.unwrap().0, 1);
            assert_eq!(g.append(b"frame2".to_vec()).await.unwrap().0, 2);
            g.compact(2, b"snap01".to_vec()).await.unwrap();
            assert_eq!(g.base, 2);
            assert_eq!(g.head(), 3);
            assert_eq!(g.entries.len(), 1);
            // Stale snapshot rejected
            assert_eq!(
                g.compact(2, b"old".to_vec()).await,
                Err(StoreError::StaleSnapshot)
            );
        }
        store.abandon(&room).await;
        store.close().await;

        // Simulate a torn final append on disk
        let log_path = dir.join(format!("{room_id}.log"));
        let mut raw = fs::read(&log_path).await.unwrap();
        raw.extend_from_slice(&50u32.to_be_bytes());
        raw.extend_from_slice(b"partial");
        fs::write(&log_path, &raw).await.unwrap();

        // Reopen in a fresh store
        let store2 = RoomStore::new(dir.clone(), quota, 4 * 1024 * 1024, log);
        store2.init().await.unwrap();
        let room2 = store2.open(room_id).await.unwrap();
        {
            let g = room2.inner.lock().await;
            assert_eq!(g.base, 2);
            assert_eq!(g.head(), 3);
            assert_eq!(g.snapshot.as_deref().map(Vec::as_slice), Some(b"snap01".as_slice()));
            assert_eq!(g.entries.len(), 1);
            assert_eq!(g.entries[0].as_slice(), b"frame2");
        }
        store2.abandon(&room2).await;
        store2.close().await;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
