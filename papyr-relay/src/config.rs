//! Environment-driven relay configuration matching `docs/self-hosting.md` (#4).

use crate::log::LogLevel;
use crate::metrics::MIN_METRICS_TOKEN_LENGTH;
use std::collections::HashMap;
use std::path::PathBuf;

pub const MIB: u64 = 1024 * 1024;

#[derive(Debug, Clone)]
pub struct Config {
    pub host: String,
    pub port: u16,
    pub data_dir: PathBuf,
    pub static_dir: Option<PathBuf>,
    pub access_token: String,
    pub allowed_origins: Vec<String>,
    pub max_update_bytes: usize,
    pub max_snapshot_bytes: usize,
    pub max_awareness_bytes: usize,
    pub max_list_bytes: usize,
    pub auth_timeout_ms: u64,
    pub max_room_bytes: u64,
    pub max_total_bytes: u64,
    pub max_peers_per_room: usize,
    pub max_connections: usize,
    pub max_connections_per_ip: usize,
    pub trust_proxy: bool,
    pub messages_per_second: u64,
    pub send_high_water_bytes: usize,
    pub send_stall_ms: u64,
    pub max_backlog_bytes: usize,
    pub metrics_token: String,
    pub log_level: LogLevel,
    pub log_client_ip: bool,
}

impl Default for Config {
    fn default() -> Self {
        Self::from_map(&HashMap::new()).expect("default config is always valid")
    }
}

fn parse_bool(val: Option<&str>) -> bool {
    matches!(
        val.map(|s| s.trim().to_ascii_lowercase()).as_deref(),
        Some("1" | "true" | "yes" | "on")
    )
}

fn parse_u64(map: &HashMap<String, String>, name: &str, fallback: u64) -> Result<u64, String> {
    let Some(raw) = map.get(name).map(String::as_str).filter(|s| !s.is_empty()) else {
        return Ok(fallback);
    };
    raw.trim()
        .parse::<u64>()
        .map_err(|_| format!("{name} must be a non-negative integer"))
}

impl Config {
    pub fn from_env() -> Result<Self, String> {
        let map: HashMap<String, String> = std::env::vars().collect();
        Self::from_map(&map)
    }

    pub fn from_map(map: &HashMap<String, String>) -> Result<Self, String> {
        let host = map
            .get("HOST")
            .filter(|s| !s.is_empty())
            .cloned()
            .unwrap_or_else(|| "0.0.0.0".to_string());
        let port_u64 = parse_u64(map, "PORT", 8787)?;
        let port = u16::try_from(port_u64)
            .map_err(|_| "PORT must be between 0 and 65535".to_string())?;
        let data_dir = map
            .get("DATA_DIR")
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("relay-data"));
        let static_dir = map
            .get("STATIC_DIR")
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let access_token = map
            .get("RELAY_ACCESS_TOKEN")
            .cloned()
            .unwrap_or_default();
        let allowed_origins = map
            .get("ALLOWED_ORIGINS")
            .map(|s| {
                s.split(',')
                    .map(str::trim)
                    .filter(|o| !o.is_empty())
                    .map(String::from)
                    .collect()
            })
            .unwrap_or_default();

        let max_update_bytes = parse_u64(map, "MAX_UPDATE_BYTES", MIB)? as usize;
        let max_snapshot_bytes = parse_u64(map, "MAX_SNAPSHOT_BYTES", 16 * MIB)? as usize;
        let max_awareness_bytes = parse_u64(map, "MAX_AWARENESS_BYTES", 64 * 1024)? as usize;
        let max_list_bytes = parse_u64(map, "MAX_LIST_BYTES", 256 * 1024)? as usize;
        let auth_timeout_ms = parse_u64(map, "AUTH_TIMEOUT_MS", 10_000)?;
        let max_room_bytes = parse_u64(map, "MAX_ROOM_BYTES", 128 * MIB)?;
        let max_total_bytes = parse_u64(map, "MAX_TOTAL_BYTES", 4096 * MIB)?;
        let max_peers_per_room = parse_u64(map, "MAX_PEERS_PER_ROOM", 64)? as usize;
        let max_connections = parse_u64(map, "MAX_CONNECTIONS", 1000)? as usize;
        let max_connections_per_ip = parse_u64(map, "MAX_CONNECTIONS_PER_IP", 32)? as usize;
        let trust_proxy = parse_bool(map.get("TRUST_PROXY").map(String::as_str));
        let messages_per_second = parse_u64(map, "MESSAGES_PER_SECOND", 60)?;

        let metrics_token = map.get("METRICS_TOKEN").cloned().unwrap_or_default();
        if !metrics_token.is_empty() && metrics_token.len() < MIN_METRICS_TOKEN_LENGTH {
            return Err(format!(
                "METRICS_TOKEN must be at least {MIN_METRICS_TOKEN_LENGTH} characters"
            ));
        }

        let log_level = LogLevel::parse(map.get("LOG_LEVEL").map(String::as_str))?;
        let log_client_ip = parse_bool(map.get("LOG_CLIENT_IP").map(String::as_str));

        let max_backlog_bytes = max_room_bytes
            .saturating_add(2u64.saturating_mul(max_snapshot_bytes as u64))
            .min(usize::MAX as u64) as usize;

        Ok(Self {
            host,
            port,
            data_dir,
            static_dir,
            access_token,
            allowed_origins,
            max_update_bytes,
            max_snapshot_bytes,
            max_awareness_bytes,
            max_list_bytes,
            auth_timeout_ms,
            max_room_bytes,
            max_total_bytes,
            max_peers_per_room,
            max_connections,
            max_connections_per_ip,
            trust_proxy,
            messages_per_second,
            send_high_water_bytes: MIB as usize,
            send_stall_ms: 30_000,
            max_backlog_bytes,
            metrics_token,
            log_level,
            log_client_ip,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_short_metrics_token() {
        let mut m = HashMap::new();
        m.insert("METRICS_TOKEN".into(), "short".into());
        let err = Config::from_map(&m).unwrap_err();
        assert!(err.contains("METRICS_TOKEN"));
    }

    #[test]
    fn refuses_invalid_log_level_and_negative_numbers() {
        let mut m = HashMap::new();
        m.insert("LOG_LEVEL".into(), "verbose".into());
        assert!(Config::from_map(&m).unwrap_err().contains("LOG_LEVEL"));

        let mut m2 = HashMap::new();
        m2.insert("MAX_CONNECTIONS".into(), "-5".into());
        assert!(Config::from_map(&m2).unwrap_err().contains("MAX_CONNECTIONS"));
    }

    #[test]
    fn parses_origins_and_booleans() {
        let mut m = HashMap::new();
        m.insert(
            "ALLOWED_ORIGINS".into(),
            "https://a.example, https://b.example ,".into(),
        );
        m.insert("TRUST_PROXY".into(), "true".into());
        m.insert("LOG_CLIENT_IP".into(), "1".into());
        let cfg = Config::from_map(&m).unwrap();
        assert_eq!(
            cfg.allowed_origins,
            vec!["https://a.example", "https://b.example"]
        );
        assert!(cfg.trust_proxy);
        assert!(cfg.log_client_ip);
    }
}
