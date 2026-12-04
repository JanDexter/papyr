//! EdDSA (Ed25519) JSON Web Tokens.
//!
//! This is the whole trust boundary for the sync backend: a token says who
//! the caller is, and every permission decision is made from that identity
//! plus a lookup. So it is kept small enough to read in one sitting.
//!
//! # Why asymmetric
//!
//! The token this replaces was HS256 — one shared secret, held by whatever
//! verified the token and by whatever minted it. That makes verifying and
//! forging the same capability, so the Worker could not check a token
//! without also being able to issue one.
//!
//! Ed25519 splits those. The private key stays in SSM and is read only by
//! the auth Lambda, which signs. The public key ships to the Worker, which
//! can verify and cannot mint. A Worker compromise then leaks no ability to
//! impersonate anyone.
//!
//! # Why here
//!
//! Signing happens in a Lambda (native) and verifying happens in the Worker
//! (`wasm32-unknown-unknown`). One implementation for both is the only way
//! the two agree about what a valid token is — the same reason the TeX log
//! parser moved into this crate.
//!
//! Nothing in this module reads a clock or a file. `now` is a parameter, so
//! the expiry boundary is testable, and so this compiles for wasm, where
//! there is no system clock to read.

use crate::access::Role;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};

/// Length of an Ed25519 key, private or public, in bytes.
pub const KEY_LEN: usize = 32;

/// The only algorithm this accepts.
const ALGORITHM: &str = "EdDSA";

/// What a token asserts: identity, and nothing else.
///
/// Field names match the payload the TypeScript Worker minted, so tokens
/// issued before this module existed stay readable and the frontend needs no
/// change. It treats the token as opaque, but the Worker does not.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Claims {
    pub user_id: String,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    /// Expiry, seconds since the Unix epoch.
    pub exp: u64,
    /// Present only on a token minted for an anonymous share link.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<Scope>,
    /// Present only on a room ticket: a short-lived token that opens one
    /// collaboration room and nothing else. See [`RoomGrant`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room: Option<RoomGrant>,
}

/// Permission to join one collaboration room.
///
/// The Worker that relays rooms holds no database, so it cannot look up a
/// role when someone connects. The auth function looks it up instead and
/// signs the answer into a ticket; the Worker checks the signature and the
/// room id, and tags the socket read-only or read-write from `write`.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RoomGrant {
    /// The room id exactly as the client will request it.
    pub id: String,
    pub write: bool,
}

/// How far in the future a room ticket may expire.
///
/// Tickets are minted for 60 seconds — long enough to open a socket. A
/// ticket claiming more is refused, so a bug that mints long-lived tickets
/// cannot quietly turn a removed member's ticket into standing access.
pub const MAX_ROOM_TICKET_SECONDS: u64 = 5 * 60;

/// A grant limited to one project at one role.
///
/// A token carrying this confers nothing outside `project_id`, which is what
/// lets an anonymous share link be handed out without it becoming an account.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Scope {
    pub project_id: String,
    pub role: Role,
}

/// The most a share link may grant.
///
/// A link is a URL: it gets forwarded, pasted into chat and indexed. Write
/// access should require an account that can be named and revoked
/// individually, so anything above this is refused at both ends — see
/// [`verify`].
pub const MAX_SCOPE_ROLE: Role = Role::Commenter;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JwtError {
    /// Not three base64url segments, or a segment is not valid JSON.
    Malformed,
    /// The header names an algorithm other than EdDSA.
    ///
    /// Kept distinct from [`JwtError::BadSignature`] because it is the
    /// signature of an attack — `alg: none` and downgrade-to-HMAC both land
    /// here — and is worth seeing separately in a log.
    UnsupportedAlgorithm,
    /// The signature does not verify under the given public key.
    BadSignature,
    /// `exp` is in the past.
    Expired,
    /// The token is well formed and correctly signed but claims more than a
    /// token of its kind is permitted to.
    ExcessiveScope,
    /// The key is not 32 bytes.
    BadKey,
}

impl std::fmt::Display for JwtError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let text = match self {
            JwtError::Malformed => "malformed token",
            JwtError::UnsupportedAlgorithm => "unsupported signature algorithm",
            JwtError::BadSignature => "signature does not verify",
            JwtError::Expired => "token has expired",
            JwtError::ExcessiveScope => "token claims a scope it may not hold",
            JwtError::BadKey => "key is not a 32-byte Ed25519 key",
        };
        f.write_str(text)
    }
}

impl std::error::Error for JwtError {}

#[derive(Serialize, Deserialize)]
struct Header {
    alg: String,
    typ: String,
}

/// Signs `claims`, producing a compact-serialisation JWT.
///
/// `private_key` is the 32-byte Ed25519 seed. Ed25519 signing is
/// deterministic, so this needs no source of randomness — which is what lets
/// it run in wasm without a random number generator.
pub fn sign(claims: &Claims, private_key: &[u8; KEY_LEN]) -> Result<String, JwtError> {
    let header = Header {
        alg: ALGORITHM.to_string(),
        typ: "JWT".to_string(),
    };
    let header_json = serde_json::to_vec(&header).map_err(|_| JwtError::Malformed)?;
    let payload_json = serde_json::to_vec(claims).map_err(|_| JwtError::Malformed)?;

    let signing_input = format!(
        "{}.{}",
        URL_SAFE_NO_PAD.encode(header_json),
        URL_SAFE_NO_PAD.encode(payload_json)
    );

    let key = SigningKey::from_bytes(private_key);
    let signature = key.sign(signing_input.as_bytes());

    Ok(format!(
        "{}.{}",
        signing_input,
        URL_SAFE_NO_PAD.encode(signature.to_bytes())
    ))
}

/// Verifies `token` against `public_key` and returns its claims.
///
/// Checks are ordered so that nothing is trusted before the signature is
/// proven: the algorithm is pinned, the signature verified, and only then is
/// the payload read for expiry and scope. Reading `exp` from an unverified
/// payload would let anyone edit their own expiry.
///
/// `now` is seconds since the Unix epoch.
pub fn verify(token: &str, public_key: &[u8; KEY_LEN], now: u64) -> Result<Claims, JwtError> {
    let mut parts = token.split('.');
    let (header_b64, payload_b64, signature_b64) =
        match (parts.next(), parts.next(), parts.next(), parts.next()) {
            (Some(h), Some(p), Some(s), None) => (h, p, s),
            _ => return Err(JwtError::Malformed),
        };

    let header_bytes = URL_SAFE_NO_PAD
        .decode(header_b64)
        .map_err(|_| JwtError::Malformed)?;
    let header: Header = serde_json::from_slice(&header_bytes).map_err(|_| JwtError::Malformed)?;

    // Before the signature, because a token asking to be verified under a
    // different algorithm is not a token with a bad signature, it is an
    // attempt to change the rules.
    if header.alg != ALGORITHM {
        return Err(JwtError::UnsupportedAlgorithm);
    }

    let signature_bytes = URL_SAFE_NO_PAD
        .decode(signature_b64)
        .map_err(|_| JwtError::Malformed)?;
    let signature_bytes: [u8; 64] = signature_bytes
        .try_into()
        .map_err(|_| JwtError::BadSignature)?;
    let signature = Signature::from_bytes(&signature_bytes);

    let verifying_key = VerifyingKey::from_bytes(public_key).map_err(|_| JwtError::BadKey)?;
    let signing_input = format!("{}.{}", header_b64, payload_b64);
    verifying_key
        .verify(signing_input.as_bytes(), &signature)
        .map_err(|_| JwtError::BadSignature)?;

    let payload_bytes = URL_SAFE_NO_PAD
        .decode(payload_b64)
        .map_err(|_| JwtError::Malformed)?;
    let claims: Claims = serde_json::from_slice(&payload_bytes).map_err(|_| JwtError::Malformed)?;

    // RFC 7519: the current time must be *before* exp, so expiring at this
    // instant means expired.
    if now >= claims.exp {
        return Err(JwtError::Expired);
    }

    // A correct signature proves we minted it; it does not prove we were
    // right to. If a bug in the minting path ever writes an editor-level
    // share scope, this refuses it rather than honouring our own mistake.
    if let Some(scope) = &claims.scope {
        if !MAX_SCOPE_ROLE.at_least(scope.role) {
            return Err(JwtError::ExcessiveScope);
        }
    }

    // The same reasoning for room tickets: short-lived by construction, and
    // one kind of grant only. A ticket is minted already resolved to a room
    // and a write flag, so a share scope riding along on it has no meaning
    // and is refused rather than interpreted.
    if claims.room.is_some()
        && (claims.scope.is_some() || claims.exp - now > MAX_ROOM_TICKET_SECONDS)
    {
        return Err(JwtError::ExcessiveScope);
    }

    Ok(claims)
}

/// The public key matching a private one.
///
/// Deploying the pair means putting the private key in SSM and the public
/// key in the Worker's environment. Deriving the second from the first
/// removes the step where the two come from different keypairs and every
/// token silently fails to verify.
pub fn public_key_of(private_key: &[u8; KEY_LEN]) -> [u8; KEY_LEN] {
    SigningKey::from_bytes(private_key)
        .verifying_key()
        .to_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fixed key, so a failure is reproducible rather than depending on
    /// which random key the run happened to draw.
    const PRIVATE: [u8; KEY_LEN] = [7u8; KEY_LEN];
    const OTHER_PRIVATE: [u8; KEY_LEN] = [9u8; KEY_LEN];

    const NOW: u64 = 1_700_000_000;

    fn claims() -> Claims {
        Claims {
            user_id: "u1".into(),
            display_name: "Jan".into(),
            email: Some("jan@example.com".into()),
            exp: NOW + 3600,
            scope: None,
            room: None,
        }
    }

    fn public() -> [u8; KEY_LEN] {
        public_key_of(&PRIVATE)
    }

    /// Replaces one segment of a token, keeping the rest.
    fn with_segment(token: &str, index: usize, replacement: &str) -> String {
        let mut parts: Vec<String> = token.split('.').map(str::to_string).collect();
        parts[index] = replacement.to_string();
        parts.join(".")
    }

    #[test]
    fn a_signed_token_verifies_and_round_trips_its_claims() {
        let token = sign(&claims(), &PRIVATE).unwrap();
        assert_eq!(verify(&token, &public(), NOW).unwrap(), claims());
    }

    #[test]
    fn the_header_names_eddsa() {
        let token = sign(&claims(), &PRIVATE).unwrap();
        let header_b64 = token.split('.').next().unwrap();
        let header = URL_SAFE_NO_PAD.decode(header_b64).unwrap();
        let header: Header = serde_json::from_slice(&header).unwrap();
        assert_eq!(header.alg, "EdDSA");
        assert_eq!(header.typ, "JWT");
    }

    #[test]
    fn segments_are_base64url_without_padding() {
        // A token travels in an Authorization header and, for the WebSocket
        // handshake, in a query string. '+', '/' and '=' would all need
        // escaping there, and the escaping is what gets forgotten.
        let token = sign(&claims(), &PRIVATE).unwrap();
        assert!(
            !token.contains('+') && !token.contains('/') && !token.contains('='),
            "token is not URL-safe: {token}"
        );
    }

    #[test]
    fn a_token_without_an_email_round_trips() {
        // Not every identity provider returns one; the claim is optional and
        // must not become the string "null".
        let mut without = claims();
        without.email = None;
        let token = sign(&without, &PRIVATE).unwrap();
        assert_eq!(verify(&token, &public(), NOW).unwrap().email, None);
    }

    #[test]
    fn a_token_expiring_later_is_still_valid_a_second_before() {
        let token = sign(&claims(), &PRIVATE).unwrap();
        assert!(verify(&token, &public(), claims().exp - 1).is_ok());
    }

    #[test]
    fn a_token_is_expired_at_the_instant_it_expires() {
        // The boundary decides whether a token works for one more request.
        let token = sign(&claims(), &PRIVATE).unwrap();
        assert_eq!(
            verify(&token, &public(), claims().exp),
            Err(JwtError::Expired)
        );
    }

    #[test]
    fn a_token_past_its_expiry_is_rejected() {
        let token = sign(&claims(), &PRIVATE).unwrap();
        assert_eq!(
            verify(&token, &public(), claims().exp + 1),
            Err(JwtError::Expired)
        );
    }

    #[test]
    fn an_edited_payload_is_rejected() {
        // The attack: take your own valid token, change userId to someone
        // else's, keep the signature.
        let token = sign(&claims(), &PRIVATE).unwrap();
        let mut forged = claims();
        forged.user_id = "someone-else".into();
        let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&forged).unwrap());

        assert_eq!(
            verify(&with_segment(&token, 1, &payload), &public(), NOW),
            Err(JwtError::BadSignature)
        );
    }

    #[test]
    fn an_extended_expiry_is_rejected() {
        // The other half of the same attack: keep who you are, move exp.
        let token = sign(&claims(), &PRIVATE).unwrap();
        let mut forged = claims();
        forged.exp = NOW + 10_000_000;
        let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&forged).unwrap());

        assert_eq!(
            verify(&with_segment(&token, 1, &payload), &public(), NOW),
            Err(JwtError::BadSignature)
        );
    }

    #[test]
    fn an_edited_header_is_rejected() {
        // The signature covers header and payload, so swapping the header
        // for another valid EdDSA header must still fail.
        let token = sign(&claims(), &PRIVATE).unwrap();
        let header = URL_SAFE_NO_PAD.encode(br#"{"typ":"JWT","alg":"EdDSA"}"#);

        assert_eq!(
            verify(&with_segment(&token, 0, &header), &public(), NOW),
            Err(JwtError::BadSignature)
        );
    }

    #[test]
    fn a_flipped_signature_bit_is_rejected() {
        let token = sign(&claims(), &PRIVATE).unwrap();
        let signature_b64 = token.split('.').nth(2).unwrap();
        let mut signature = URL_SAFE_NO_PAD.decode(signature_b64).unwrap();
        signature[0] ^= 1;
        let tampered = URL_SAFE_NO_PAD.encode(&signature);

        assert_eq!(
            verify(&with_segment(&token, 2, &tampered), &public(), NOW),
            Err(JwtError::BadSignature)
        );
    }

    #[test]
    fn a_token_signed_by_another_key_is_rejected() {
        // What a stolen public key gets you: nothing.
        let token = sign(&claims(), &OTHER_PRIVATE).unwrap();
        assert_eq!(verify(&token, &public(), NOW), Err(JwtError::BadSignature));
    }

    #[test]
    fn alg_none_is_rejected() {
        // The classic JWT attack: strip the signature and claim there is no
        // algorithm. It must fail as an algorithm error, not be accepted
        // because the empty signature "matches".
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"none","typ":"JWT"}"#);
        let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims()).unwrap());
        let token = format!("{header}.{payload}.");

        assert_eq!(
            verify(&token, &public(), NOW),
            Err(JwtError::UnsupportedAlgorithm)
        );
    }

    #[test]
    fn a_downgrade_to_hmac_is_rejected() {
        // The tokens this replaces were HS256. An attacker who knows that
        // may try to have the public key read as an HMAC secret — the key
        // is public, so that would forge tokens at will.
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"HS256","typ":"JWT"}"#);
        let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims()).unwrap());
        let token = format!("{header}.{payload}.c2ln");

        assert_eq!(
            verify(&token, &public(), NOW),
            Err(JwtError::UnsupportedAlgorithm)
        );
    }

    #[test]
    fn a_token_with_the_wrong_number_of_segments_is_rejected() {
        for token in ["", "a", "a.b", "a.b.c.d"] {
            assert_eq!(
                verify(token, &public(), NOW),
                Err(JwtError::Malformed),
                "accepted {token:?}"
            );
        }
    }

    #[test]
    fn a_segment_that_is_not_base64_is_rejected() {
        let token = sign(&claims(), &PRIVATE).unwrap();
        // '!' is outside the base64url alphabet.
        assert_eq!(
            verify(&with_segment(&token, 0, "!!!"), &public(), NOW),
            Err(JwtError::Malformed)
        );
    }

    #[test]
    fn a_signature_of_the_wrong_length_is_rejected() {
        let token = sign(&claims(), &PRIVATE).unwrap();
        let short = URL_SAFE_NO_PAD.encode([0u8; 32]);
        assert_eq!(
            verify(&with_segment(&token, 2, &short), &public(), NOW),
            Err(JwtError::BadSignature)
        );
    }

    #[test]
    fn a_payload_missing_a_required_claim_is_rejected() {
        // exp is not optional: a token without one would never expire.
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"EdDSA","typ":"JWT"}"#);
        let payload = URL_SAFE_NO_PAD.encode(br#"{"userId":"u1","displayName":"Jan"}"#);
        let signing_input = format!("{header}.{payload}");
        let signature = SigningKey::from_bytes(&PRIVATE).sign(signing_input.as_bytes());
        let token = format!(
            "{signing_input}.{}",
            URL_SAFE_NO_PAD.encode(signature.to_bytes())
        );

        assert_eq!(verify(&token, &public(), NOW), Err(JwtError::Malformed));
    }

    #[test]
    fn a_scoped_token_round_trips_its_scope() {
        let mut scoped = claims();
        scoped.scope = Some(Scope {
            project_id: "p1".into(),
            role: Role::Viewer,
        });
        let token = sign(&scoped, &PRIVATE).unwrap();
        assert_eq!(verify(&token, &public(), NOW).unwrap().scope, scoped.scope);
    }

    #[test]
    fn a_share_scope_may_reach_commenter() {
        let mut scoped = claims();
        scoped.scope = Some(Scope {
            project_id: "p1".into(),
            role: Role::Commenter,
        });
        let token = sign(&scoped, &PRIVATE).unwrap();
        assert!(verify(&token, &public(), NOW).is_ok());
    }

    #[test]
    fn a_share_scope_above_commenter_is_refused_even_when_correctly_signed() {
        // Defence in depth against ourselves: the signature proves we minted
        // it, not that minting it was correct.
        for role in [Role::Editor, Role::Owner] {
            let mut scoped = claims();
            scoped.scope = Some(Scope {
                project_id: "p1".into(),
                role,
            });
            let token = sign(&scoped, &PRIVATE).unwrap();
            assert_eq!(
                verify(&token, &public(), NOW),
                Err(JwtError::ExcessiveScope),
                "{role:?} was accepted as a share scope"
            );
        }
    }

    #[test]
    fn an_expired_scoped_token_reports_expiry_not_scope() {
        // Both checks are on the same token; expiry is the one that matters
        // to a caller deciding whether to refresh.
        let mut scoped = claims();
        scoped.scope = Some(Scope {
            project_id: "p1".into(),
            role: Role::Owner,
        });
        let token = sign(&scoped, &PRIVATE).unwrap();
        assert_eq!(
            verify(&token, &public(), scoped.exp + 1),
            Err(JwtError::Expired)
        );
    }

    #[test]
    fn the_public_key_is_derived_from_the_private_one() {
        assert_ne!(public_key_of(&PRIVATE), public_key_of(&OTHER_PRIVATE));
        assert_eq!(public_key_of(&PRIVATE), public_key_of(&PRIVATE));
    }

    #[test]
    fn an_all_zero_public_key_verifies_nothing() {
        // A key left unset reads as zeroes. That must not become "accepts
        // everything"; Ed25519 has small-order points and dalek rejects
        // them, and this pins that behaviour.
        let token = sign(&claims(), &PRIVATE).unwrap();
        assert!(verify(&token, &[0u8; KEY_LEN], NOW).is_err());
    }

    // ---- room tickets -------------------------------------------------------

    fn ticket(exp: u64, write: bool) -> Claims {
        let mut c = claims();
        c.exp = exp;
        c.room = Some(RoomGrant {
            id: "proj::p1::workspace".into(),
            write,
        });
        c
    }

    #[test]
    fn a_room_ticket_round_trips_its_grant() {
        let t = ticket(NOW + 60, true);
        let token = sign(&t, &PRIVATE).unwrap();
        assert_eq!(verify(&token, &public(), NOW).unwrap().room, t.room);
    }

    #[test]
    fn a_ticket_may_live_up_to_the_limit_and_no_longer() {
        let at_limit = sign(&ticket(NOW + MAX_ROOM_TICKET_SECONDS, false), &PRIVATE).unwrap();
        assert!(verify(&at_limit, &public(), NOW).is_ok());

        // A minting bug that issues a day-long ticket must fail closed.
        let too_long = sign(&ticket(NOW + MAX_ROOM_TICKET_SECONDS + 1, false), &PRIVATE).unwrap();
        assert_eq!(
            verify(&too_long, &public(), NOW),
            Err(JwtError::ExcessiveScope)
        );
    }

    #[test]
    fn a_long_ticket_becomes_acceptable_only_once_it_is_nearly_expired() {
        // The limit is on the time remaining, so a correctly short ticket
        // verified later is still fine, and an over-long one is refused
        // until it is no longer over-long — never usable beyond the limit.
        let token = sign(&ticket(NOW + 3600, true), &PRIVATE).unwrap();
        assert!(verify(&token, &public(), NOW).is_err());
        assert!(verify(&token, &public(), NOW + 3600 - MAX_ROOM_TICKET_SECONDS).is_ok());
    }

    #[test]
    fn a_ticket_cannot_also_carry_a_share_scope() {
        let mut both = ticket(NOW + 60, false);
        both.scope = Some(Scope {
            project_id: "p1".into(),
            role: Role::Viewer,
        });
        let token = sign(&both, &PRIVATE).unwrap();
        assert_eq!(
            verify(&token, &public(), NOW),
            Err(JwtError::ExcessiveScope)
        );
    }

    #[test]
    fn tokens_minted_before_rooms_existed_still_verify() {
        // No `room` key at all in the payload.
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"EdDSA","typ":"JWT"}"#);
        let payload = URL_SAFE_NO_PAD.encode(
            format!(
                r#"{{"userId":"u1","displayName":"Jan","exp":{}}}"#,
                NOW + 60
            )
            .as_bytes(),
        );
        let signing_input = format!("{header}.{payload}");
        let signature = SigningKey::from_bytes(&PRIVATE).sign(signing_input.as_bytes());
        let token = format!(
            "{signing_input}.{}",
            URL_SAFE_NO_PAD.encode(signature.to_bytes())
        );
        assert_eq!(verify(&token, &public(), NOW).unwrap().room, None);
    }
}
