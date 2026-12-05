//! End-to-end encrypted relay wire protocol (v1 legacy capability rooms and v2
//! member-access rooms) (#4, #92, #101, #107).
//!
//! Pure verification and framing logic shared by `papyr-relay` (and any Pro
//! relay extensions). The relay never decrypts document ciphertext: it verifies
//! room-key binding, Ed25519 signatures, connection challenge proofs, member
//! lists, one-time invite bindings, and key epochs.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

// ---------------------------------------------------------------------------
// Wire constants (must match src/p2p/frames.ts and src/p2p/membership.ts)
// ---------------------------------------------------------------------------

pub const FRAME_VERSION_1: u8 = 1;
pub const FRAME_VERSION_2: u8 = 2;

pub const KIND_UPDATE: u8 = 0;
pub const KIND_AWARENESS: u8 = 1;
pub const KIND_SNAPSHOT: u8 = 2;
pub const KIND_PROOF: u8 = 3;
pub const KIND_AUTH: u8 = 4;
pub const KIND_LIST: u8 = 5;

pub const NONCE_BYTES: usize = 32;
pub const SIG_BYTES: usize = 64;
pub const IV_BYTES: usize = 12;
pub const GCM_TAG_BYTES: usize = 16;
pub const ID_BYTES: usize = 32;
pub const BIND_BYTES: usize = 32 + 32 + 64;

/// Server -> client message types.
pub const S_ENTRY: u8 = 0x10;
pub const S_AWARENESS: u8 = 0x11;
pub const S_SNAPSHOT: u8 = 0x12;
pub const S_SYNCED: u8 = 0x13;
pub const S_ACK: u8 = 0x14;
pub const S_REJECT: u8 = 0x15;
pub const S_CHALLENGE: u8 = 0x16;
pub const S_MEMBERS: u8 = 0x17;
pub const S_DENIED: u8 = 0x18;

/// Maximum taken invite ids remembered per room for "already used" responses.
pub const MAX_USED_INVITES: usize = 1000;

const ROOM_DOMAIN_V1: &[u8] = b"papyr-room-v1";
const ROOM_DOMAIN_V2: &[u8] = b"papyr-room-v2";
const FRAME_DOMAIN: &[u8] = b"papyr-frame-v1";
const PROOF_DOMAIN: &[u8] = b"papyr-proof-v1";
const AUTH_DOMAIN: &[u8] = b"papyr-auth-v2";
const BIND_DOMAIN: &[u8] = b"papyr-bind-v2";
const LIST_DOMAIN: &[u8] = b"papyr-list-v2";

/// Frame rejection codes sent in `[S_REJECT][code]`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum RejectCode {
    Malformed = 1,
    BadSignature = 2,
    TooLarge = 3,
    RoomFull = 4,
    StaleSnapshot = 5,
    RateLimited = 6,
    NotEditor = 7,
    BadList = 8,
    StaleEpoch = 9,
    StaleList = 10,
}

impl RejectCode {
    pub fn as_u8(self) -> u8 {
        self as u8
    }

    /// Lowercase Prometheus label matching `relay/metrics.mjs`.
    pub fn label(self) -> &'static str {
        match self {
            Self::Malformed => "malformed",
            Self::BadSignature => "bad_signature",
            Self::TooLarge => "too_large",
            Self::RoomFull => "room_full",
            Self::StaleSnapshot => "stale_snapshot",
            Self::RateLimited => "rate_limited",
            Self::NotEditor => "not_editor",
            Self::BadList => "bad_list",
            Self::StaleEpoch => "stale_epoch",
            Self::StaleList => "stale_list",
        }
    }

    pub fn from_u8(code: u8) -> Option<Self> {
        match code {
            1 => Some(Self::Malformed),
            2 => Some(Self::BadSignature),
            3 => Some(Self::TooLarge),
            4 => Some(Self::RoomFull),
            5 => Some(Self::StaleSnapshot),
            6 => Some(Self::RateLimited),
            7 => Some(Self::NotEditor),
            8 => Some(Self::BadList),
            9 => Some(Self::StaleEpoch),
            10 => Some(Self::StaleList),
            _ => None,
        }
    }
}

/// Member denial codes sent in `[S_DENIED][code]`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum DeniedCode {
    NotMember = 1,
    Expired = 2,
    Used = 3,
    Removed = 4,
    BadAuth = 5,
    Timeout = 6,
}

impl DeniedCode {
    pub fn as_u8(self) -> u8 {
        self as u8
    }
}

// ---------------------------------------------------------------------------
// Helpers: base64url, IDs, room hashes, framing
// ---------------------------------------------------------------------------

pub fn is_base64url(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Validates a 32-byte value encoded as unpadded base64url (43 chars).
pub fn is_valid_id(s: &str) -> bool {
    s.len() == 43 && is_base64url(s)
}

pub fn encode_base64url(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn decode_base64url(s: &str) -> Option<Vec<u8>> {
    if !is_base64url(s) {
        return None;
    }
    URL_SAFE_NO_PAD.decode(s).ok()
}

pub fn decode_fixed_base64url<const N: usize>(s: &str) -> Option<[u8; N]> {
    let v = decode_base64url(s)?;
    v.try_into().ok()
}

/// Computes `base64url(SHA-256("papyr-room-v1" || public_key))`.
pub fn room_id_v1(public_key: &[u8; 32]) -> String {
    let mut h = Sha256::new();
    h.update(ROOM_DOMAIN_V1);
    h.update(public_key);
    encode_base64url(&h.finalize())
}

/// Computes `base64url(SHA-256("papyr-room-v2" || owner_public_key))`.
pub fn room_id_v2(owner_public_key: &[u8; 32]) -> String {
    let mut h = Sha256::new();
    h.update(ROOM_DOMAIN_V2);
    h.update(owner_public_key);
    encode_base64url(&h.finalize())
}

/// Short, irreversible log tag for a room id: first 8 lowercase hex chars of SHA-256(id).
pub fn room_tag(room_id: &str) -> String {
    let digest = Sha256::digest(room_id.as_bytes());
    format!(
        "{:02x}{:02x}{:02x}{:02x}",
        digest[0], digest[1], digest[2], digest[3]
    )
}

/// Encodes `[msg_type][n as big-endian u32]`.
pub fn server_header(msg_type: u8, n: u32) -> [u8; 5] {
    let be = n.to_be_bytes();
    [msg_type, be[0], be[1], be[2], be[3]]
}

fn verify_ed25519(key: &VerifyingKey, sig_bytes: &[u8], parts: &[&[u8]]) -> bool {
    let Ok(sig_arr): Result<[u8; 64], _> = sig_bytes.try_into() else {
        return false;
    };
    let sig = Signature::from_bytes(&sig_arr);
    let total: usize = parts.iter().map(|p| p.len()).sum();
    let mut msg = Vec::with_capacity(total);
    for p in parts {
        msg.extend_from_slice(p);
    }
    key.verify(&msg, &sig).is_ok()
}

// ---------------------------------------------------------------------------
// Version 1 (legacy capability rooms)
// ---------------------------------------------------------------------------

/// Verified v1 client frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CheckedV1Frame {
    Update,
    Awareness,
    Snapshot { up_to: u32 },
}

/// Returns the room's Ed25519 verifying key if `pk_b64` hashes to `room_id`
/// under the v1 room domain.
pub fn verify_key_for_room_v1(room_id: &str, pk_b64: &str) -> Option<VerifyingKey> {
    if !is_valid_id(room_id) {
        return None;
    }
    let pk = decode_fixed_base64url::<32>(pk_b64)?;
    if room_id_v1(&pk) != room_id {
        return None;
    }
    VerifyingKey::from_bytes(&pk).ok()
}

/// Verifies a v1 client frame (`KIND_UPDATE`, `KIND_AWARENESS`, or `KIND_SNAPSHOT`).
pub fn check_frame_v1(
    room_id: &str,
    verify_key: &VerifyingKey,
    frame: &[u8],
) -> Result<CheckedV1Frame, RejectCode> {
    if frame.len() < 2 || frame[0] != FRAME_VERSION_1 {
        return Err(RejectCode::Malformed);
    }
    let kind = frame[1];
    if kind == KIND_AWARENESS {
        if frame.len() < 2 + IV_BYTES + GCM_TAG_BYTES {
            return Err(RejectCode::Malformed);
        }
        return Ok(CheckedV1Frame::Awareness);
    }
    if kind != KIND_UPDATE && kind != KIND_SNAPSHOT {
        return Err(RejectCode::Malformed);
    }
    let hl = if kind == KIND_SNAPSHOT { 6 } else { 2 };
    if frame.len() < hl + SIG_BYTES + IV_BYTES + GCM_TAG_BYTES {
        return Err(RejectCode::Malformed);
    }
    let head = &frame[..hl];
    let sig = &frame[hl..hl + SIG_BYTES];
    let rest = &frame[hl + SIG_BYTES..];
    if !verify_ed25519(verify_key, sig, &[FRAME_DOMAIN, room_id.as_bytes(), head, rest]) {
        return Err(RejectCode::BadSignature);
    }
    if kind == KIND_SNAPSHOT {
        let up_to = u32::from_be_bytes([head[2], head[3], head[4], head[5]]);
        Ok(CheckedV1Frame::Snapshot { up_to })
    } else {
        Ok(CheckedV1Frame::Update)
    }
}

/// Verifies a v1 editor connection proof `[1][KIND_PROOF][sig 64]` over
/// `"papyr-proof-v1" || room_id || nonce`.
pub fn check_proof_v1(
    room_id: &str,
    verify_key: &VerifyingKey,
    nonce: &[u8; NONCE_BYTES],
    frame: &[u8],
) -> bool {
    if frame.len() != 2 + SIG_BYTES || frame[0] != FRAME_VERSION_1 || frame[1] != KIND_PROOF {
        return false;
    }
    verify_ed25519(
        verify_key,
        &frame[2..],
        &[PROOF_DOMAIN, room_id.as_bytes(), nonce],
    )
}

// ---------------------------------------------------------------------------
// Version 2 (member-access rooms)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemberRole {
    Owner,
    Editor,
    Viewer,
}

impl MemberRole {
    pub fn can_write(self) -> bool {
        matches!(self, Self::Owner | Self::Editor)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemberEntry {
    pub id: String,
    pub role: MemberRole,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InviteEntry {
    pub id: String,
    pub role: MemberRole,
    pub expires: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemberList {
    pub version: u64,
    pub epoch: u32,
    pub members: Vec<MemberEntry>,
    pub invites: Vec<InviteEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InviteBinding {
    pub invite: String,
    pub member: String,
    pub x: String,
    pub sig: String,
}

#[derive(Debug, Clone, Default)]
pub struct MembershipState {
    pub list_frame: Option<Vec<u8>>,
    pub list: Option<MemberList>,
    pub bindings: Vec<InviteBinding>,
    pub used: Vec<String>,
    pub bytes: usize,
}

#[derive(Debug, Clone)]
pub struct AuthBind {
    pub x: String,
    pub invite: String,
    pub sig: String,
}

#[derive(Debug, Clone)]
pub struct AuthResult {
    pub who: String,
    pub verify_key: VerifyingKey,
    pub bind: Option<AuthBind>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AdmissionResult {
    Admitted {
        role: MemberRole,
        binding: Option<InviteBinding>,
    },
    Denied(DeniedCode),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CheckedV2Frame {
    Update { epoch: u32 },
    Awareness { epoch: u32 },
    Snapshot { epoch: u32, up_to: u32 },
}

impl CheckedV2Frame {
    pub fn epoch(self) -> u32 {
        match self {
            Self::Update { epoch }
            | Self::Awareness { epoch }
            | Self::Snapshot { epoch, .. } => epoch,
        }
    }
}

/// Returns `(owner_verify_key, owner_id_b64)` if `pk_b64` hashes to `room_id`
/// under the v2 member room domain.
pub fn member_room_key(room_id: &str, pk_b64: &str) -> Option<(VerifyingKey, String)> {
    if !is_valid_id(room_id) {
        return None;
    }
    let pk = decode_fixed_base64url::<32>(pk_b64)?;
    if room_id_v2(&pk) != room_id {
        return None;
    }
    let key = VerifyingKey::from_bytes(&pk).ok()?;
    Some((key, encode_base64url(&pk)))
}

/// Verifies a v2 auth frame `[2][4][who 32][sig 64][bind 128?]`.
pub fn check_auth_v2(
    room_id: &str,
    nonce: &[u8; NONCE_BYTES],
    frame: &[u8],
) -> Option<AuthResult> {
    let valid_len = frame.len() == 2 + ID_BYTES + SIG_BYTES
        || frame.len() == 2 + ID_BYTES + SIG_BYTES + BIND_BYTES;
    if !valid_len || frame[0] != FRAME_VERSION_2 || frame[1] != KIND_AUTH {
        return None;
    }
    let who = &frame[2..2 + ID_BYTES];
    let sig = &frame[2 + ID_BYTES..2 + ID_BYTES + SIG_BYTES];
    let tail = &frame[2 + ID_BYTES + SIG_BYTES..];

    let who_arr: [u8; 32] = who.try_into().ok()?;
    let verify_key = VerifyingKey::from_bytes(&who_arr).ok()?;
    if !verify_ed25519(
        &verify_key,
        sig,
        &[AUTH_DOMAIN, room_id.as_bytes(), nonce, who, tail],
    ) {
        return None;
    }

    let bind = if tail.len() == BIND_BYTES {
        Some(AuthBind {
            x: encode_base64url(&tail[0..32]),
            invite: encode_base64url(&tail[32..64]),
            sig: encode_base64url(&tail[64..128]),
        })
    } else {
        None
    };

    Some(AuthResult {
        who: encode_base64url(who),
        verify_key,
        bind,
    })
}

fn parse_non_owner_role(v: &serde_json::Value) -> Option<MemberRole> {
    match v.as_str()? {
        "editor" => Some(MemberRole::Editor),
        "viewer" => Some(MemberRole::Viewer),
        _ => None,
    }
}

fn parse_safe_u64(v: &serde_json::Value) -> Option<u64> {
    let n = v.as_u64()?;
    // Matches JS Number.isSafeInteger(v) && v >= 0
    if n <= 9_007_199_254_740_991 {
        Some(n)
    } else {
        None
    }
}

/// Parses and validates the relay-relevant fields of a v2 member list JSON.
pub fn parse_member_list(json: &str, room_id: &str) -> Option<MemberList> {
    let val: serde_json::Value = serde_json::from_str(json).ok()?;
    let obj = val.as_object()?;
    if obj.get("v")?.as_u64()? != 2 {
        return None;
    }
    if obj.get("room")?.as_str()? != room_id {
        return None;
    }
    let version = parse_safe_u64(obj.get("version")?)?;
    if version < 1 {
        return None;
    }
    let epoch_u64 = parse_safe_u64(obj.get("epoch")?)?;
    let epoch = u32::try_from(epoch_u64).ok()?;

    let raw_members = obj.get("members")?.as_array()?;
    let mut members = Vec::with_capacity(raw_members.len());
    for m in raw_members {
        let mo = m.as_object()?;
        let id = mo.get("id")?.as_str()?;
        if !is_valid_id(id) {
            return None;
        }
        let role = parse_non_owner_role(mo.get("role")?)?;
        members.push(MemberEntry {
            id: id.to_string(),
            role,
        });
    }

    let raw_invites = obj.get("invites")?.as_array()?;
    let mut invites = Vec::with_capacity(raw_invites.len());
    for i in raw_invites {
        let io = i.as_object()?;
        let id = io.get("id")?.as_str()?;
        if !is_valid_id(id) {
            return None;
        }
        let role = parse_non_owner_role(io.get("role")?)?;
        let expires = parse_safe_u64(io.get("expires")?)?;
        invites.push(InviteEntry {
            id: id.to_string(),
            role,
            expires,
        });
    }

    Some(MemberList {
        version,
        epoch,
        members,
        invites,
    })
}

/// Verifies an owner-signed member list frame `[2][5][sig 64][json]`.
pub fn check_list_v2(
    room_id: &str,
    owner_key: &VerifyingKey,
    frame: &[u8],
) -> Option<MemberList> {
    if frame.len() < 2 + SIG_BYTES + 2
        || frame[0] != FRAME_VERSION_2
        || frame[1] != KIND_LIST
    {
        return None;
    }
    let sig = &frame[2..2 + SIG_BYTES];
    let json = &frame[2 + SIG_BYTES..];
    if !verify_ed25519(owner_key, sig, &[LIST_DOMAIN, room_id.as_bytes(), json]) {
        return None;
    }
    let json_str = std::str::from_utf8(json).ok()?;
    parse_member_list(json_str, room_id)
}

/// Verifies that an invite binding was signed by the one-time invite key.
pub fn verify_binding_signature(room_id: &str, b: &InviteBinding) -> bool {
    let Some(invite_pk) = decode_fixed_base64url::<32>(&b.invite) else {
        return false;
    };
    let Some(sig) = decode_fixed_base64url::<64>(&b.sig) else {
        return false;
    };
    let Some(member_pk) = decode_fixed_base64url::<32>(&b.member) else {
        return false;
    };
    let Some(x_pk) = decode_fixed_base64url::<32>(&b.x) else {
        return false;
    };
    let Ok(verify_key) = VerifyingKey::from_bytes(&invite_pk) else {
        return false;
    };
    verify_ed25519(
        &verify_key,
        &sig,
        &[BIND_DOMAIN, room_id.as_bytes(), &member_pk, &x_pk],
    )
}

/// The role `who` currently holds without taking any new invite.
pub fn current_role(m: &MembershipState, owner_id: &str, who: &str) -> Option<MemberRole> {
    if who == owner_id {
        return Some(MemberRole::Owner);
    }
    let list = m.list.as_ref()?;
    if let Some(member) = list.members.iter().find(|e| e.id == who) {
        return Some(member.role);
    }
    if let Some(bound) = m.bindings.iter().find(|b| b.member == who) {
        if let Some(inv) = list.invites.iter().find(|i| i.id == bound.invite) {
            return Some(inv.role);
        }
    }
    None
}

/// Decides whether an authenticated connection is admitted to a member room.
pub fn admit_member(
    m: &MembershipState,
    room_id: &str,
    owner_id: &str,
    auth: &AuthResult,
    now_ms: u64,
) -> AdmissionResult {
    if let Some(role) = current_role(m, owner_id, &auth.who) {
        return AdmissionResult::Admitted {
            role,
            binding: None,
        };
    }
    let (Some(list), Some(bind)) = (m.list.as_ref(), auth.bind.as_ref()) else {
        return AdmissionResult::Denied(DeniedCode::NotMember);
    };
    let Some(inv) = list.invites.iter().find(|i| i.id == bind.invite) else {
        return AdmissionResult::Denied(if m.used.iter().any(|u| u == &bind.invite) {
            DeniedCode::Used
        } else {
            DeniedCode::NotMember
        });
    };
    if m.bindings.iter().any(|b| b.invite == inv.id) {
        return AdmissionResult::Denied(DeniedCode::Used);
    }
    if inv.expires > 0 && now_ms > inv.expires {
        return AdmissionResult::Denied(DeniedCode::Expired);
    }
    let binding = InviteBinding {
        invite: inv.id.clone(),
        member: auth.who.clone(),
        x: bind.x.clone(),
        sig: bind.sig.clone(),
    };
    if !verify_binding_signature(room_id, &binding) {
        return AdmissionResult::Denied(DeniedCode::BadAuth);
    }
    AdmissionResult::Admitted {
        role: inv.role,
        binding: Some(binding),
    }
}

/// Returns a new membership state with `binding` appended and its invite recorded as used.
pub fn with_binding(m: &MembershipState, binding: InviteBinding) -> MembershipState {
    let mut next = m.clone();
    next.used.push(binding.invite.clone());
    if next.used.len() > MAX_USED_INVITES {
        let excess = next.used.len() - MAX_USED_INVITES;
        next.used.drain(0..excess);
    }
    next.bindings.push(binding);
    next
}

/// Verifies a v2 document or presence frame signed by `signer_id`.
pub fn check_member_frame_v2(
    room_id: &str,
    verify_key: &VerifyingKey,
    signer_id: &str,
    frame: &[u8],
) -> Result<CheckedV2Frame, RejectCode> {
    if frame.len() < 2 || frame[0] != FRAME_VERSION_2 {
        return Err(RejectCode::Malformed);
    }
    let kind = frame[1];
    if kind != KIND_UPDATE && kind != KIND_AWARENESS && kind != KIND_SNAPSHOT {
        return Err(RejectCode::Malformed);
    }
    let hl = 2 + 4 + ID_BYTES + if kind == KIND_SNAPSHOT { 4 } else { 0 };
    if frame.len() < hl + SIG_BYTES + IV_BYTES + GCM_TAG_BYTES {
        return Err(RejectCode::Malformed);
    }
    let head = &frame[..hl];
    let frame_signer = encode_base64url(&head[6..6 + ID_BYTES]);
    if frame_signer != signer_id {
        return Err(RejectCode::BadSignature);
    }
    let sig = &frame[hl..hl + SIG_BYTES];
    let rest = &frame[hl + SIG_BYTES..];
    if !verify_ed25519(verify_key, sig, &[FRAME_DOMAIN, room_id.as_bytes(), head, rest]) {
        return Err(RejectCode::BadSignature);
    }
    let epoch = u32::from_be_bytes([head[2], head[3], head[4], head[5]]);
    match kind {
        KIND_UPDATE => Ok(CheckedV2Frame::Update { epoch }),
        KIND_AWARENESS => Ok(CheckedV2Frame::Awareness { epoch }),
        KIND_SNAPSHOT => {
            let off = 6 + ID_BYTES;
            let up_to = u32::from_be_bytes([head[off], head[off + 1], head[off + 2], head[off + 3]]);
            Ok(CheckedV2Frame::Snapshot { epoch, up_to })
        }
        _ => Err(RejectCode::Malformed),
    }
}

/// Encodes `[S_MEMBERS][json]` sent to admitted peers in a member room.
pub fn encode_members_message(m: &MembershipState) -> Vec<u8> {
    #[derive(Serialize)]
    struct WireMembers<'a> {
        list: Option<String>,
        bindings: &'a [InviteBinding],
    }
    let payload = WireMembers {
        list: m.list_frame.as_deref().map(encode_base64url),
        bindings: &m.bindings,
    };
    let json = serde_json::to_vec(&payload).unwrap_or_else(|_| b"{}".to_vec());
    let mut out = Vec::with_capacity(1 + json.len());
    out.push(S_MEMBERS);
    out.extend_from_slice(&json);
    out
}

/// Encodes `<roomId>.members` disk JSON format (compatible with Node relay).
pub fn encode_membership_disk(m: &MembershipState) -> Vec<u8> {
    #[derive(Serialize)]
    struct DiskMembers<'a> {
        list: Option<String>,
        bindings: &'a [InviteBinding],
        used: &'a [String],
    }
    let payload = DiskMembers {
        list: m.list_frame.as_deref().map(encode_base64url),
        bindings: &m.bindings,
        used: &m.used,
    };
    serde_json::to_vec(&payload).unwrap_or_else(|_| b"{}".to_vec())
}

/// Decodes `<roomId>.members` disk JSON format. Returns `None` if unreadable JSON.
pub fn decode_membership_disk(text: &str, room_id: &str) -> Option<MembershipState> {
    let val: serde_json::Value = serde_json::from_str(text).ok()?;
    let obj = val.as_object()?;
    let mut state = MembershipState {
        bytes: text.len(),
        ..Default::default()
    };

    if let Some(list_b64) = obj.get("list").and_then(|v| v.as_str()) {
        if let Some(frame) = decode_base64url(list_b64) {
            if frame.len() >= 2 + SIG_BYTES + 2 {
                if let Ok(json_str) = std::str::from_utf8(&frame[2 + SIG_BYTES..]) {
                    if let Some(parsed) = parse_member_list(json_str, room_id) {
                        state.list_frame = Some(frame);
                        state.list = Some(parsed);
                    }
                }
            }
        }
    }

    if let Some(used) = obj.get("used").and_then(|v| v.as_array()) {
        let mut ids: Vec<String> = used
            .iter()
            .filter_map(|v| v.as_str())
            .filter(|s| is_valid_id(s))
            .map(String::from)
            .collect();
        if ids.len() > MAX_USED_INVITES {
            ids.drain(0..ids.len() - MAX_USED_INVITES);
        }
        state.used = ids;
    }

    if let Some(bindings) = obj.get("bindings").and_then(|v| v.as_array()) {
        for b in bindings {
            let Some(bo) = b.as_object() else { continue };
            let (Some(invite), Some(member), Some(x), Some(sig)) = (
                bo.get("invite").and_then(|v| v.as_str()),
                bo.get("member").and_then(|v| v.as_str()),
                bo.get("x").and_then(|v| v.as_str()),
                bo.get("sig").and_then(|v| v.as_str()),
            ) else {
                continue;
            };
            if is_valid_id(invite) && is_valid_id(member) && is_valid_id(x) {
                state.bindings.push(InviteBinding {
                    invite: invite.to_string(),
                    member: member.to_string(),
                    x: x.to_string(),
                    sig: sig.to_string(),
                });
            }
        }
    }

    Some(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    fn keypair(seed_byte: u8) -> (SigningKey, VerifyingKey, String) {
        let sk = SigningKey::from_bytes(&[seed_byte; 32]);
        let vk = sk.verifying_key();
        let b64 = encode_base64url(vk.as_bytes());
        (sk, vk, b64)
    }

    fn test_nonce(seed: u8) -> [u8; NONCE_BYTES] {
        std::array::from_fn(|i| seed.wrapping_add(i as u8))
    }

    fn sign_parts(sk: &SigningKey, parts: &[&[u8]]) -> [u8; 64] {
        let mut msg = Vec::new();
        for p in parts {
            msg.extend_from_slice(p);
        }
        sk.sign(&msg).to_bytes()
    }

    #[test]
    fn v1_room_key_and_frame_verification() {
        let (sk, vk, pk_b64) = keypair(7);
        let room_id = room_id_v1(vk.as_bytes());
        assert!(is_valid_id(&room_id));
        assert!(verify_key_for_room_v1(&room_id, &pk_b64).is_some());
        // v1 room id does not validate as v2 room id
        assert!(member_room_key(&room_id, &pk_b64).is_none());

        // Proof verification
        let nonce = test_nonce(42);
        let proof_sig = sign_parts(&sk, &[PROOF_DOMAIN, room_id.as_bytes(), &nonce]);
        let mut proof = vec![FRAME_VERSION_1, KIND_PROOF];
        proof.extend_from_slice(&proof_sig);
        assert!(check_proof_v1(&room_id, &vk, &nonce, &proof));
        assert!(!check_proof_v1(&room_id, &vk, &test_nonce(99), &proof));

        // Update frame
        let head = [FRAME_VERSION_1, KIND_UPDATE];
        let rest = vec![0xabu8; IV_BYTES + GCM_TAG_BYTES + 10];
        let sig = sign_parts(&sk, &[FRAME_DOMAIN, room_id.as_bytes(), &head, &rest]);
        let mut frame = Vec::new();
        frame.extend_from_slice(&head);
        frame.extend_from_slice(&sig);
        frame.extend_from_slice(&rest);
        assert_eq!(check_frame_v1(&room_id, &vk, &frame), Ok(CheckedV1Frame::Update));

        // Tamper ciphertext -> BadSignature
        let mut bad = frame.clone();
        *bad.last_mut().unwrap() ^= 1;
        assert_eq!(check_frame_v1(&room_id, &vk, &bad), Err(RejectCode::BadSignature));

        // Snapshot frame
        let mut snap_head = vec![FRAME_VERSION_1, KIND_SNAPSHOT];
        snap_head.extend_from_slice(&42u32.to_be_bytes());
        let snap_sig = sign_parts(&sk, &[FRAME_DOMAIN, room_id.as_bytes(), &snap_head, &rest]);
        let mut snap = Vec::new();
        snap.extend_from_slice(&snap_head);
        snap.extend_from_slice(&snap_sig);
        snap.extend_from_slice(&rest);
        assert_eq!(
            check_frame_v1(&room_id, &vk, &snap),
            Ok(CheckedV1Frame::Snapshot { up_to: 42 })
        );
    }

    #[test]
    fn v2_member_auth_list_invite_and_frame_verification() {
        let (owner_sk, owner_vk, owner_b64) = keypair(1);
        let (alice_sk, alice_vk, alice_b64) = keypair(2);
        let (inv_sk, _inv_vk, inv_b64) = keypair(3);
        let room_id = room_id_v2(owner_vk.as_bytes());
        let (vk, owner_id) = member_room_key(&room_id, &owner_b64).expect("valid v2 room");
        assert_eq!(owner_id, owner_b64);
        assert_eq!(vk, owner_vk);

        // Build and verify signed member list with one invite
        let list_json = serde_json::json!({
            "v": 2,
            "room": room_id,
            "version": 1,
            "epoch": 3,
            "members": [],
            "invites": [{ "id": inv_b64, "role": "editor", "expires": 2_000_000_000_000u64 }]
        })
        .to_string();
        let list_sig = sign_parts(
            &owner_sk,
            &[LIST_DOMAIN, room_id.as_bytes(), list_json.as_bytes()],
        );
        let mut list_frame = vec![FRAME_VERSION_2, KIND_LIST];
        list_frame.extend_from_slice(&list_sig);
        list_frame.extend_from_slice(list_json.as_bytes());

        let parsed = check_list_v2(&room_id, &owner_vk, &list_frame).expect("valid list");
        assert_eq!(parsed.version, 1);
        assert_eq!(parsed.epoch, 3);

        let state = MembershipState {
            list_frame: Some(list_frame.clone()),
            list: Some(parsed),
            bindings: vec![],
            used: vec![],
            bytes: 0,
        };

        // Alice authenticates using the invite binding
        let nonce = test_nonce(5);
        let x_bytes = [9u8; 32];
        let bind_sig = sign_parts(
            &inv_sk,
            &[BIND_DOMAIN, room_id.as_bytes(), alice_vk.as_bytes(), &x_bytes],
        );
        let mut tail = Vec::with_capacity(BIND_BYTES);
        tail.extend_from_slice(&x_bytes);
        tail.extend_from_slice(inv_sk.verifying_key().as_bytes());
        tail.extend_from_slice(&bind_sig);

        let auth_sig = sign_parts(
            &alice_sk,
            &[AUTH_DOMAIN, room_id.as_bytes(), &nonce, alice_vk.as_bytes(), &tail],
        );
        let mut auth_frame = vec![FRAME_VERSION_2, KIND_AUTH];
        auth_frame.extend_from_slice(alice_vk.as_bytes());
        auth_frame.extend_from_slice(&auth_sig);
        auth_frame.extend_from_slice(&tail);

        let auth = check_auth_v2(&room_id, &nonce, &auth_frame).expect("valid auth");
        assert_eq!(auth.who, alice_b64);

        // Expired timestamp rejects
        assert_eq!(
            admit_member(&state, &room_id, &owner_id, &auth, 3_000_000_000_000),
            AdmissionResult::Denied(DeniedCode::Expired)
        );

        // Valid timestamp admits with binding
        let admitted = admit_member(&state, &room_id, &owner_id, &auth, 1_000_000);
        let binding = match admitted {
            AdmissionResult::Admitted {
                role: MemberRole::Editor,
                binding: Some(b),
            } => b,
            other => panic!("unexpected admission: {other:?}"),
        };
        let state2 = with_binding(&state, binding);
        assert_eq!(current_role(&state2, &owner_id, &alice_b64), Some(MemberRole::Editor));

        // Second taker with the same invite gets Denied(Used)
        let (bob_sk, bob_vk, _) = keypair(4);
        let bob_bind_sig = sign_parts(
            &inv_sk,
            &[BIND_DOMAIN, room_id.as_bytes(), bob_vk.as_bytes(), &x_bytes],
        );
        let mut bob_tail = Vec::with_capacity(BIND_BYTES);
        bob_tail.extend_from_slice(&x_bytes);
        bob_tail.extend_from_slice(inv_sk.verifying_key().as_bytes());
        bob_tail.extend_from_slice(&bob_bind_sig);
        let bob_auth_sig = sign_parts(
            &bob_sk,
            &[AUTH_DOMAIN, room_id.as_bytes(), &nonce, bob_vk.as_bytes(), &bob_tail],
        );
        let mut bob_auth_frame = vec![FRAME_VERSION_2, KIND_AUTH];
        bob_auth_frame.extend_from_slice(bob_vk.as_bytes());
        bob_auth_frame.extend_from_slice(&bob_auth_sig);
        bob_auth_frame.extend_from_slice(&bob_tail);
        let bob_auth = check_auth_v2(&room_id, &nonce, &bob_auth_frame).unwrap();
        assert_eq!(
            admit_member(&state2, &room_id, &owner_id, &bob_auth, 1_000_000),
            AdmissionResult::Denied(DeniedCode::Used)
        );

        // Alice sends a v2 update frame for epoch 3
        let mut head = vec![FRAME_VERSION_2, KIND_UPDATE];
        head.extend_from_slice(&3u32.to_be_bytes());
        head.extend_from_slice(alice_vk.as_bytes());
        let rest = vec![0x55u8; IV_BYTES + GCM_TAG_BYTES + 4];
        let sig = sign_parts(&alice_sk, &[FRAME_DOMAIN, room_id.as_bytes(), &head, &rest]);
        let mut frame = Vec::new();
        frame.extend_from_slice(&head);
        frame.extend_from_slice(&sig);
        frame.extend_from_slice(&rest);
        assert_eq!(
            check_member_frame_v2(&room_id, &alice_vk, &alice_b64, &frame),
            Ok(CheckedV2Frame::Update { epoch: 3 })
        );
        // Wrong signer id rejects
        assert_eq!(
            check_member_frame_v2(&room_id, &alice_vk, &owner_id, &frame),
            Err(RejectCode::BadSignature)
        );

        // Disk round-trip
        let disk = String::from_utf8(encode_membership_disk(&state2)).unwrap();
        let reloaded = decode_membership_disk(&disk, &room_id).unwrap();
        assert_eq!(reloaded.list.as_ref().unwrap().epoch, 3);
        assert_eq!(reloaded.bindings.len(), 1);
        assert_eq!(reloaded.used.len(), 1);
    }
}
