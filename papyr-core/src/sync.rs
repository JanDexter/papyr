//! Framing for the collaboration relay, and what the relay does with each
//! frame.
//!
//! Every frame on a room's WebSocket starts with a type byte:
//!
//! ```text
//!   0  document update   persisted and relayed, writers only
//!   1  awareness         relayed, not persisted, from anyone
//! ```
//!
//! The previous protocol sent document updates raw, with no type byte, and
//! told the two apart by the first byte of the payload. A Yjs update begins
//! with the number of clients it covers, which is almost always 1 — the
//! awareness byte. So edits were classified as cursor movements: never
//! saved, relayed even from read-only viewers, and dropped by peers that
//! tried to apply them as awareness (#74).
//!
//! Explicit framing removes the guess for clients that speak it. For any
//! that do not, an awareness frame is also checked to *be* an awareness
//! update before it is relayed. Awareness is the one frame type accepted
//! from read-only peers, so it is the one an old or hostile client would
//! use to slip a document edit past the write check.

/// Type byte of a document update.
pub const MSG_SYNC: u8 = 0;
/// Type byte of an awareness update (cursors, presence).
pub const MSG_AWARENESS: u8 = 1;

/// What the relay does with an incoming frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    /// A document update from a writer: store it, and send it to the others.
    PersistAndRelay,
    /// Awareness: send it to the others; it is ephemeral.
    Relay,
    /// Not forwarded and not stored.
    Drop,
}

/// Decides the fate of `frame` from a peer that may or may not write.
///
/// Awareness is accepted from read-only peers: a viewer's cursor is not a
/// change to the document. A document update from one is dropped, which is
/// the enforcement of read-only — client-side read-only is a courtesy, since
/// a viewer can patch their client.
pub fn judge(frame: &[u8], writable: bool) -> Verdict {
    match frame.split_first() {
        Some((&MSG_SYNC, payload)) if !payload.is_empty() => {
            if writable {
                Verdict::PersistAndRelay
            } else {
                Verdict::Drop
            }
        }
        Some((&MSG_AWARENESS, payload)) if is_awareness_update(payload) => Verdict::Relay,
        _ => Verdict::Drop,
    }
}

/// Frames a document update for the wire.
pub fn sync_frame(update: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(update.len() + 1);
    frame.push(MSG_SYNC);
    frame.extend_from_slice(update);
    frame
}

/// The update inside a document frame, or `None` if it is not one.
pub fn update_of(frame: &[u8]) -> Option<&[u8]> {
    match frame.split_first() {
        Some((&MSG_SYNC, payload)) if !payload.is_empty() => Some(payload),
        _ => None,
    }
}

/// Whether `payload` is a well-formed y-protocols awareness update:
///
/// ```text
///   varuint count, then count × (varuint clientID, varuint clock, varstring JSON)
/// ```
///
/// consuming every byte, with each state valid JSON. Only the shape is
/// checked; the relay never interprets cursor contents.
pub fn is_awareness_update(payload: &[u8]) -> bool {
    let mut cursor = payload;
    let Some(count) = read_varuint(&mut cursor) else {
        return false;
    };
    // Each entry is at least three bytes, so a count beyond that is a lie
    // that would otherwise loop for a long time on a short frame.
    if count == 0 || count > payload.len() as u64 / 3 {
        return false;
    }
    for _ in 0..count {
        if read_varuint(&mut cursor).is_none() || read_varuint(&mut cursor).is_none() {
            return false;
        }
        let Some(len) = read_varuint(&mut cursor) else {
            return false;
        };
        let Ok(len) = usize::try_from(len) else {
            return false;
        };
        if len > cursor.len() {
            return false;
        }
        let (state, rest) = cursor.split_at(len);
        if serde_json::from_slice::<serde::de::IgnoredAny>(state).is_err() {
            return false;
        }
        cursor = rest;
    }
    cursor.is_empty()
}

/// lib0's variable-length unsigned integer: 7 bits per byte, least
/// significant group first, high bit set on every byte but the last.
fn read_varuint(cursor: &mut &[u8]) -> Option<u64> {
    let mut value: u64 = 0;
    for shift in (0..64).step_by(7) {
        let (&byte, rest) = cursor.split_first()?;
        *cursor = rest;
        value |= u64::from(byte & 0x7F) << shift;
        if byte & 0x80 == 0 {
            return Some(value);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A real incremental edit: `insert(0, "hello")` on a fresh `Y.Doc`,
    /// captured from the project's own `yjs`. It begins with 1, the
    /// awareness byte — the whole of #74 in one array.
    const RAW_EDIT: &[u8] = &[
        1, 1, 233, 182, 180, 176, 1, 0, 4, 1, 1, 116, 5, 104, 101, 108, 108, 111, 0,
    ];

    /// A real awareness update from `y-protocols`: one client setting
    /// `{user: {name, color}, cursor: {anchor}}`.
    const AWARENESS_STATE: &[u8] = &[
        1, 148, 141, 163, 227, 3, 1, 60, 123, 34, 117, 115, 101, 114, 34, 58, 123, 34, 110, 97,
        109, 101, 34, 58, 34, 74, 97, 110, 34, 44, 34, 99, 111, 108, 111, 114, 34, 58, 34, 35, 102,
        48, 48, 34, 125, 44, 34, 99, 117, 114, 115, 111, 114, 34, 58, 123, 34, 97, 110, 99, 104,
        111, 114, 34, 58, 51, 125, 125,
    ];

    /// The same client leaving: its state set to `null`.
    const AWARENESS_REMOVED: &[u8] = &[1, 148, 141, 163, 227, 3, 2, 4, 110, 117, 108, 108];

    fn awareness_frame(payload: &[u8]) -> Vec<u8> {
        let mut frame = vec![MSG_AWARENESS];
        frame.extend_from_slice(payload);
        frame
    }

    #[test]
    fn a_writers_update_is_persisted_and_relayed() {
        assert_eq!(judge(&sync_frame(RAW_EDIT), true), Verdict::PersistAndRelay);
    }

    #[test]
    fn a_readers_update_is_dropped() {
        assert_eq!(judge(&sync_frame(RAW_EDIT), false), Verdict::Drop);
    }

    #[test]
    fn real_awareness_is_relayed_from_anyone() {
        for payload in [AWARENESS_STATE, AWARENESS_REMOVED] {
            let frame = awareness_frame(payload);
            assert_eq!(judge(&frame, true), Verdict::Relay);
            assert_eq!(judge(&frame, false), Verdict::Relay);
        }
    }

    #[test]
    fn an_unframed_edit_cannot_pass_as_awareness() {
        // The #74 bug as a regression test. A client on the old protocol
        // sends this edit raw; its first byte is the awareness type. It must
        // not be relayed — from a viewer that would be an edit past the
        // write check — and must never be persisted.
        assert_eq!(judge(RAW_EDIT, false), Verdict::Drop);
        assert_eq!(judge(RAW_EDIT, true), Verdict::Drop);
    }

    #[test]
    fn a_frame_that_is_almost_awareness_is_dropped() {
        // Truncated, trailing bytes, a state that is not JSON, a count that
        // promises more entries than there are bytes.
        let truncated = &AWARENESS_STATE[..AWARENESS_STATE.len() - 1];
        let mut trailing = AWARENESS_STATE.to_vec();
        trailing.push(0);
        let mut not_json = AWARENESS_REMOVED.to_vec();
        *not_json.last_mut().unwrap() = b'!';
        let mut overcount = AWARENESS_REMOVED.to_vec();
        overcount[0] = 0x7F;

        for payload in [truncated, &trailing, &not_json, &overcount, &[0][..]] {
            assert_eq!(
                judge(&awareness_frame(payload), false),
                Verdict::Drop,
                "{payload:?}"
            );
        }
    }

    #[test]
    fn unknown_types_and_empty_frames_are_dropped() {
        for frame in [
            &[][..],
            &[MSG_SYNC],
            &[MSG_AWARENESS],
            &[2, 1, 2],
            &[0xFF, 0],
        ] {
            assert_eq!(judge(frame, true), Verdict::Drop, "{frame:?}");
        }
    }

    #[test]
    fn framing_round_trips() {
        let frame = sync_frame(RAW_EDIT);
        assert_eq!(frame[0], MSG_SYNC);
        assert_eq!(update_of(&frame), Some(RAW_EDIT));
        assert_eq!(update_of(&awareness_frame(AWARENESS_STATE)), None);
        assert_eq!(update_of(&[MSG_SYNC]), None);
    }

    #[test]
    fn reads_lib0_varuints() {
        let mut c: &[u8] = &[148, 141, 163, 227, 3];
        // The client id y-protocols wrote, as lib0 encodes it.
        assert_eq!(read_varuint(&mut c), Some(1_013_499_540));
        assert!(c.is_empty());
        let mut c: &[u8] = &[0x80, 0x80];
        assert_eq!(read_varuint(&mut c), None, "unterminated");
    }
}
