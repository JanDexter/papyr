//! Structured JSON-lines logger with secret and room-id scrubbing (#4, #112).
//!
//! Mirrors `relay/log.mjs`:
//! - One JSON object per line on stdout (`time`, `level`, `msg`, plus fields).
//! - Configured secrets (access token, metrics token) are replaced with `[redacted]`.
//! - Any 43-character base64url run (room ids, Ed25519 public keys) is replaced
//!   by `room:<8-hex-sha256>` so an error message or file path can never leak a
//!   full room id or key.

use chrono::Utc;
use papyr_core::p2p::room_tag;
use serde_json::{Map, Value};
use std::io::Write;
use std::sync::Arc;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum LogLevel {
    Debug = 10,
    Info = 20,
    Warn = 30,
    Error = 40,
    Silent = 100,
}

impl LogLevel {
    pub fn parse(value: Option<&str>) -> Result<Self, String> {
        let name = value.unwrap_or("info").trim().to_ascii_lowercase();
        let name = if name.is_empty() { "info" } else { name.as_str() };
        match name {
            "debug" => Ok(Self::Debug),
            "info" => Ok(Self::Info),
            "warn" => Ok(Self::Warn),
            "error" => Ok(Self::Error),
            "silent" => Ok(Self::Silent),
            _ => Err("LOG_LEVEL must be one of debug, info, warn, error, silent".to_string()),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Debug => "debug",
            Self::Info => "info",
            Self::Warn => "warn",
            Self::Error => "error",
            Self::Silent => "silent",
        }
    }
}

pub trait LogSink: Send + Sync + 'static {
    fn write_line(&self, line: &str);
}

struct StdoutSink;
impl LogSink for StdoutSink {
    fn write_line(&self, line: &str) {
        let mut out = std::io::stdout().lock();
        let _ = out.write_all(line.as_bytes());
    }
}

#[derive(Clone)]
pub struct Logger {
    threshold: LogLevel,
    secrets: Arc<Vec<String>>,
    sink: Arc<dyn LogSink>,
}

impl Logger {
    pub fn new(level: LogLevel, secrets: Vec<String>) -> Self {
        Self::with_sink(level, secrets, Arc::new(StdoutSink))
    }

    pub fn with_sink(level: LogLevel, secrets: Vec<String>, sink: Arc<dyn LogSink>) -> Self {
        let mut hidden: Vec<String> = secrets.into_iter().filter(|s| !s.is_empty()).collect();
        // Longest first, so a secret that contains another is replaced whole.
        hidden.sort_by_key(|b| std::cmp::Reverse(b.len()));
        Self {
            threshold: level,
            secrets: Arc::new(hidden),
            sink,
        }
    }

    pub fn level(&self) -> LogLevel {
        self.threshold
    }

    pub fn scrub(&self, text: &str) -> String {
        let mut out = text.to_string();
        for s in self.secrets.iter() {
            out = out.replace(s.as_str(), "[redacted]");
        }
        scrub_base64url_ids(&out)
    }

    fn emit(&self, level: LogLevel, msg: &str, fields: Map<String, Value>) {
        if level < self.threshold {
            return;
        }
        let mut record = Map::with_capacity(fields.len() + 3);
        record.insert("time".into(), Value::String(Utc::now().to_rfc3339()));
        record.insert("level".into(), Value::String(level.as_str().into()));
        record.insert("msg".into(), Value::String(msg.into()));
        for (k, v) in fields {
            record.insert(k, v);
        }
        let line = serde_json::to_string(&Value::Object(record)).unwrap_or_else(|_| {
            format!(
                r#"{{"time":"{}","level":"{}","msg":"{}"}}"#,
                Utc::now().to_rfc3339(),
                level.as_str(),
                msg
            )
        });
        let mut scrubbed = self.scrub(&line);
        scrubbed.push('\n');
        self.sink.write_line(&scrubbed);
    }

    pub fn debug(&self, msg: &str, fields: Map<String, Value>) {
        self.emit(LogLevel::Debug, msg, fields);
    }

    pub fn info(&self, msg: &str, fields: Map<String, Value>) {
        self.emit(LogLevel::Info, msg, fields);
    }

    pub fn warn(&self, msg: &str, fields: Map<String, Value>) {
        self.emit(LogLevel::Warn, msg, fields);
    }

    pub fn error(&self, msg: &str, fields: Map<String, Value>) {
        self.emit(LogLevel::Error, msg, fields);
    }
}

fn is_b64url_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'-' || b == b'_'
}

/// Replaces every 43-character `[A-Za-z0-9_-]` sequence with `room:<tag>`,
/// matching `/[A-Za-z0-9_-]{43}/g` in `relay/log.mjs`.
fn scrub_base64url_ids(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if is_b64url_byte(bytes[i]) {
            let start = i;
            while i < bytes.len() && is_b64url_byte(bytes[i]) && i - start < 43 {
                i += 1;
            }
            if i - start == 43 {
                let id = &input[start..i];
                out.push_str("room:");
                out.push_str(&room_tag(id));
            } else {
                out.push_str(&input[start..i]);
            }
        } else {
            let ch = input[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

/// Convenience helper for building structured log field maps.
pub fn fields(pairs: &[(&str, Value)]) -> Map<String, Value> {
    let mut m = Map::with_capacity(pairs.len());
    for (k, v) in pairs {
        m.insert((*k).to_string(), v.clone());
    }
    m
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    struct VecSink(Mutex<Vec<String>>);
    impl LogSink for VecSink {
        fn write_line(&self, line: &str) {
            self.0.lock().unwrap().push(line.to_string());
        }
    }

    #[test]
    fn scrubs_secrets_and_room_ids() {
        let sink = Arc::new(VecSink(Mutex::new(Vec::new())));
        let secret = "super-secret-token-123456".to_string();
        let room_id = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"; // 43 chars
        let logger = Logger::with_sink(LogLevel::Info, vec![secret.clone()], sink.clone());

        logger.info(
            "failed to open file",
            fields(&[
                ("event", Value::String("test".into())),
                ("detail", Value::String(format!("/data/{room_id}.log token={secret}"))),
            ]),
        );

        let lines = sink.0.lock().unwrap();
        assert_eq!(lines.len(), 1);
        let line = &lines[0];
        assert!(!line.contains(&secret));
        assert!(line.contains("[redacted]"));
        assert!(!line.contains(room_id));
        assert!(line.contains(&format!("room:{}", room_tag(room_id))));
    }
}
