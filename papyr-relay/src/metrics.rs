//! Prometheus text exposition metrics for `papyr-relay` (#4, #112).
//!
//! Matches `relay/metrics.mjs` series names, labels, auth contract, and
//! constant-time bearer token check.

use papyr_core::p2p::{
    RejectCode, KIND_AWARENESS, KIND_PROOF, KIND_SNAPSHOT, KIND_UPDATE,
};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Instant;
use subtle::ConstantTimeEq;

/// Shorter tokens are refused at start-up.
pub const MIN_METRICS_TOKEN_LENGTH: usize = 16;

pub fn frame_kind_name(kind: Option<u8>) -> &'static str {
    match kind {
        Some(KIND_UPDATE) => "update",
        Some(KIND_AWARENESS) => "awareness",
        Some(KIND_SNAPSHOT) => "snapshot",
        Some(KIND_PROOF) => "proof",
        _ => "other",
    }
}

pub fn constant_time_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    ab.len() == bb.len() && bool::from(ab.ct_eq(bb))
}

pub fn metrics_authorized(auth_header: Option<&str>, expected_token: &str) -> bool {
    if expected_token.is_empty() {
        return false;
    }
    let Some(header) = auth_header else {
        return false;
    };
    let Some(given) = header.strip_prefix("Bearer ") else {
        return false;
    };
    !given.is_empty() && constant_time_eq(given, expected_token)
}

#[derive(Debug, Clone)]
pub struct MetricsSnapshot {
    pub open_connections: usize,
    pub pending_upgrades: usize,
    pub loaded_rooms: usize,
    pub stored_bytes: u64,
    pub data_dir: std::path::PathBuf,
    pub max_total_bytes: u64,
    pub max_connections: usize,
}

pub struct Metrics {
    started_at: Instant,
    frames_received: Mutex<BTreeMap<&'static str, u64>>,
    frames_rejected: Mutex<BTreeMap<&'static str, u64>>,
    bytes_in: AtomicU64,
    bytes_out: AtomicU64,
    terminated: Mutex<BTreeMap<&'static str, u64>>,
    upgrade_rejects: Mutex<BTreeMap<u16, u64>>,
    connections_accepted: AtomicU64,
}

impl Default for Metrics {
    fn default() -> Self {
        Self::new()
    }
}

impl Metrics {
    pub fn new() -> Self {
        let mut fr = BTreeMap::new();
        for k in ["update", "awareness", "snapshot", "proof", "other"] {
            fr.insert(k, 0);
        }
        let mut frej = BTreeMap::new();
        for code in [
            RejectCode::Malformed,
            RejectCode::BadSignature,
            RejectCode::TooLarge,
            RejectCode::RoomFull,
            RejectCode::StaleSnapshot,
            RejectCode::RateLimited,
            RejectCode::NotEditor,
            RejectCode::BadList,
            RejectCode::StaleEpoch,
            RejectCode::StaleList,
        ] {
            frej.insert(code.label(), 0);
        }
        let mut term = BTreeMap::new();
        for cause in ["stall", "backlog", "heartbeat"] {
            term.insert(cause, 0);
        }
        Self {
            started_at: Instant::now(),
            frames_received: Mutex::new(fr),
            frames_rejected: Mutex::new(frej),
            bytes_in: AtomicU64::new(0),
            bytes_out: AtomicU64::new(0),
            terminated: Mutex::new(term),
            upgrade_rejects: Mutex::new(BTreeMap::new()),
            connections_accepted: AtomicU64::new(0),
        }
    }

    pub fn frame_received(&self, kind: Option<u8>, bytes: usize) {
        let label = frame_kind_name(kind);
        if let Ok(mut map) = self.frames_received.lock() {
            *map.entry(label).or_insert(0) += 1;
        }
        self.bytes_in.fetch_add(bytes as u64, Ordering::Relaxed);
    }

    pub fn frame_rejected(&self, code: RejectCode) {
        if let Ok(mut map) = self.frames_rejected.lock() {
            *map.entry(code.label()).or_insert(0) += 1;
        }
    }

    pub fn bytes_sent(&self, bytes: usize) {
        self.bytes_out.fetch_add(bytes as u64, Ordering::Relaxed);
    }

    pub fn terminated(&self, cause: &'static str) {
        if let Ok(mut map) = self.terminated.lock() {
            *map.entry(cause).or_insert(0) += 1;
        }
    }

    pub fn upgrade_rejected(&self, status: u16) {
        if let Ok(mut map) = self.upgrade_rejects.lock() {
            *map.entry(status).or_insert(0) += 1;
        }
    }

    pub fn connection_accepted(&self) {
        self.connections_accepted.fetch_add(1, Ordering::Relaxed);
    }

    pub async fn render(&self, state: MetricsSnapshot) -> String {
        let on_disk = count_rooms_on_disk(&state.data_dir).await;
        let mut out = Vec::with_capacity(64);

        push_gauge(
            &mut out,
            "papyr_relay_open_connections",
            "Open WebSocket connections.",
            state.open_connections as u64,
        );
        push_gauge(
            &mut out,
            "papyr_relay_pending_upgrades",
            "Upgrades past the cheap checks, not yet open.",
            state.pending_upgrades as u64,
        );
        push_gauge(
            &mut out,
            "papyr_relay_max_connections",
            "MAX_CONNECTIONS.",
            state.max_connections as u64,
        );
        push_gauge(
            &mut out,
            "papyr_relay_loaded_rooms",
            "Rooms held in memory (with at least one peer).",
            state.loaded_rooms as u64,
        );
        push_gauge(
            &mut out,
            "papyr_relay_rooms_on_disk",
            "Rooms with a snapshot or log file in DATA_DIR.",
            on_disk as u64,
        );
        push_gauge(
            &mut out,
            "papyr_relay_stored_bytes",
            "Bytes of room files, as counted against MAX_TOTAL_BYTES.",
            state.stored_bytes,
        );
        push_gauge(
            &mut out,
            "papyr_relay_max_total_bytes",
            "MAX_TOTAL_BYTES.",
            state.max_total_bytes,
        );

        out.push("# HELP papyr_relay_frames_received_total Binary frames received from clients, by frame kind.".into());
        out.push("# TYPE papyr_relay_frames_received_total counter".into());
        if let Ok(map) = self.frames_received.lock() {
            for (k, v) in map.iter() {
                out.push(format!(r#"papyr_relay_frames_received_total{{kind="{k}"}} {v}"#));
            }
        }

        out.push("# HELP papyr_relay_frames_rejected_total Frames refused by the relay, by reject reason.".into());
        out.push("# TYPE papyr_relay_frames_rejected_total counter".into());
        if let Ok(map) = self.frames_rejected.lock() {
            for (k, v) in map.iter() {
                out.push(format!(r#"papyr_relay_frames_rejected_total{{reason="{k}"}} {v}"#));
            }
        }

        push_counter(
            &mut out,
            "papyr_relay_bytes_received_total",
            "Bytes of WebSocket messages received from clients.",
            self.bytes_in.load(Ordering::Relaxed),
        );
        push_counter(
            &mut out,
            "papyr_relay_bytes_sent_total",
            "Bytes of WebSocket messages handed to client sockets.",
            self.bytes_out.load(Ordering::Relaxed),
        );

        out.push("# HELP papyr_relay_connections_terminated_total Connections the relay dropped, by cause (stall, backlog, heartbeat).".into());
        out.push("# TYPE papyr_relay_connections_terminated_total counter".into());
        if let Ok(map) = self.terminated.lock() {
            for (k, v) in map.iter() {
                out.push(format!(r#"papyr_relay_connections_terminated_total{{cause="{k}"}} {v}"#));
            }
        }

        out.push("# HELP papyr_relay_upgrade_rejects_total WebSocket upgrades refused, by HTTP status.".into());
        out.push("# TYPE papyr_relay_upgrade_rejects_total counter".into());
        if let Ok(map) = self.upgrade_rejects.lock() {
            for (status, v) in map.iter() {
                out.push(format!(r#"papyr_relay_upgrade_rejects_total{{status="{status}"}} {v}"#));
            }
        }

        push_counter(
            &mut out,
            "papyr_relay_connections_accepted_total",
            "WebSocket connections accepted.",
            self.connections_accepted.load(Ordering::Relaxed),
        );

        push_gauge(
            &mut out,
            "papyr_relay_process_resident_memory_bytes",
            "Resident set size of the relay process.",
            resident_memory_bytes(),
        );
        push_gauge(
            &mut out,
            "papyr_relay_uptime_seconds",
            "Seconds since the relay started.",
            self.started_at.elapsed().as_secs(),
        );

        let mut body = out.join("\n");
        body.push('\n');
        body
    }
}

fn push_gauge(out: &mut Vec<String>, name: &str, help: &str, val: u64) {
    out.push(format!("# HELP {name} {help}"));
    out.push(format!("# TYPE {name} gauge"));
    out.push(format!("{name} {val}"));
}

fn push_counter(out: &mut Vec<String>, name: &str, help: &str, val: u64) {
    out.push(format!("# HELP {name} {help}"));
    out.push(format!("# TYPE {name} counter"));
    out.push(format!("{name} {val}"));
}

async fn count_rooms_on_disk(data_dir: &Path) -> usize {
    let mut ids = std::collections::HashSet::new();
    let Ok(mut entries) = tokio::fs::read_dir(data_dir).await else {
        return 0;
    };
    while let Ok(Some(entry)) = entries.next_entry().await {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if let Some(stem) = name.strip_suffix(".snap").or_else(|| name.strip_suffix(".log")) {
            if !stem.is_empty() {
                ids.insert(stem.to_string());
            }
        }
    }
    ids.len()
}

fn resident_memory_bytes() -> u64 {
    #[cfg(target_os = "linux")]
    {
        if let Ok(statm) = std::fs::read_to_string("/proc/self/statm") {
            if let Some(rss_pages) = statm.split_whitespace().nth(1).and_then(|s| s.parse::<u64>().ok()) {
                return rss_pages.saturating_mul(4096);
            }
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bearer_authorization_requires_exact_token() {
        let tok = "metrics-token-1b8e6d4c2a907f35";
        assert!(metrics_authorized(Some(&format!("Bearer {tok}")), tok));
        assert!(!metrics_authorized(None, tok));
        assert!(!metrics_authorized(Some(tok), tok));
        assert!(!metrics_authorized(Some(&format!("Bearer {tok}x")), tok));
        assert!(!metrics_authorized(Some("Bearer anything"), ""));
    }
}
