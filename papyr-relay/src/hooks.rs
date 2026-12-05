//! Open Core extension hooks for `papyr-relay` (#4).
//!
//! `papyr-relay` ships with permissive self-hosted defaults (`AllowAllAuth`,
//! `StaticQuotaPolicy`, `NoopAuditSink`). Commercial or enterprise builds
//! (`papyr-pro`) can embed `papyr_relay` as a library crate and supply custom
//! implementations of these traits for OIDC/SSO token enforcement, per-org
//! quotas, or external audit shipping without forking the relay core.

use crate::config::Config;
use std::sync::Arc;

/// Metadata available to an `AuthHook` during a WebSocket room upgrade.
#[derive(Debug, Clone)]
pub struct UpgradeContext<'a> {
    pub room_id: &'a str,
    pub client_ip: &'a str,
    pub origin: Option<&'a str>,
    pub access_token: Option<&'a str>,
    pub is_member_room: bool,
}

#[derive(Debug, Clone)]
pub struct UpgradeRejection {
    pub status: u16,
    pub reason: &'static str,
}

/// Optional authorization hook executed before admitting a WebSocket upgrade.
pub trait AuthHook: Send + Sync + 'static {
    fn authorize_upgrade(&self, _ctx: &UpgradeContext<'_>) -> Result<(), UpgradeRejection> {
        Ok(())
    }
}

/// Per-room storage and peer count quota policy.
pub trait QuotaPolicy: Send + Sync + 'static {
    fn max_room_bytes(&self, room_id: &str) -> u64;
    fn max_peers_per_room(&self, room_id: &str) -> usize;
}

/// Structured audit event emitted on room lifecycle actions.
#[derive(Debug, Clone)]
pub struct AuditEvent {
    pub event: &'static str,
    pub room_tag: String,
    pub status: Option<u16>,
    pub detail: Option<String>,
}

/// Optional audit sink for enterprise compliance / SIEM integrations.
pub trait AuditSink: Send + Sync + 'static {
    fn record(&self, _event: AuditEvent) {}
}

#[derive(Default)]
pub struct AllowAllAuth;
impl AuthHook for AllowAllAuth {}

pub struct StaticQuotaPolicy {
    pub max_room_bytes: u64,
    pub max_peers_per_room: usize,
}

impl QuotaPolicy for StaticQuotaPolicy {
    fn max_room_bytes(&self, _room_id: &str) -> u64 {
        self.max_room_bytes
    }

    fn max_peers_per_room(&self, _room_id: &str) -> usize {
        self.max_peers_per_room
    }
}

#[derive(Default)]
pub struct NoopAuditSink;
impl AuditSink for NoopAuditSink {}

/// Bundle of extension hooks attached to a running `RelayServer`.
#[derive(Clone)]
pub struct RelayExtensions {
    pub auth: Arc<dyn AuthHook>,
    pub quota: Arc<dyn QuotaPolicy>,
    pub audit: Arc<dyn AuditSink>,
}

impl RelayExtensions {
    pub fn default_for(config: &Config) -> Self {
        Self {
            auth: Arc::new(AllowAllAuth),
            quota: Arc::new(StaticQuotaPolicy {
                max_room_bytes: config.max_room_bytes,
                max_peers_per_room: config.max_peers_per_room,
            }),
            audit: Arc::new(NoopAuditSink),
        }
    }
}
