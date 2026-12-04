//! Collaboration room ids, and what kind of access each kind needs.
//!
//! A room id names *what* a room is; *who may join* is decided per request.
//! Two kinds exist:
//!
//! ```text
//!   proj::<projectId>::…   a shared document, authorised against membership
//!   user::<userId>::…      one person's private library, only its owner
//! ```
//!
//! The id segment is percent-encoded, so an id containing `::` cannot forge
//! a different room. Ported from the TypeScript Worker's `rooms.ts`, so the
//! ids the frontend already builds keep working.

/// What a room id refers to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Room {
    Project(String),
    User(String),
}

/// Parses a room id. `None` for anything that is not one of the two kinds,
/// or whose id segment is empty or not valid percent-encoding.
pub fn parse_room(room_id: &str) -> Option<Room> {
    let mut parts = room_id.split("::");
    let kind = parts.next()?;
    let id = percent_decode(parts.next()?)?;
    if id.is_empty() {
        return None;
    }
    match kind {
        "proj" => Some(Room::Project(id)),
        "user" => Some(Room::User(id)),
        _ => None,
    }
}

/// The room for one LaTeX file in a project.
pub fn tex_room_id(project_id: &str, filename: &str) -> String {
    format!(
        "proj::{}::tex::{}",
        percent_encode(project_id),
        percent_encode(filename)
    )
}

/// The room holding one user's own library.
pub fn user_library_room_id(user_id: &str) -> String {
    format!("user::{}::library", percent_encode(user_id))
}

/// `encodeURIComponent`: everything but `A-Z a-z 0-9 - _ . ! ~ * ' ( )`.
fn percent_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'-'
            | b'_'
            | b'.'
            | b'!'
            | b'~'
            | b'*'
            | b'\''
            | b'('
            | b')' => out.push(byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// `decodeURIComponent`: `None` on a malformed escape or invalid UTF-8,
/// where the JavaScript version throws. Public because the HTTP functions
/// decode path segments the frontend encoded the same way.
pub fn percent_decode(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = bytes.get(i + 1..i + 3)?;
            let hex = std::str::from_utf8(hex).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_a_project_room() {
        assert_eq!(
            parse_room("proj::p1::workspace"),
            Some(Room::Project("p1".into()))
        );
        assert_eq!(
            parse_room("proj::p1::tex::main.tex"),
            Some(Room::Project("p1".into()))
        );
    }

    #[test]
    fn parses_a_user_room() {
        assert_eq!(
            parse_room("user::1122334455::library"),
            Some(Room::User("1122334455".into()))
        );
    }

    #[test]
    fn refuses_unknown_or_malformed_ids() {
        for id in [
            "",
            "proj",
            "proj::",
            "other::p1::x",
            "PROJ::p1::x",
            "proj::%ZZ::x",
            "proj::%E2%28::x", // not UTF-8
            "proj::%4::x",     // truncated escape
        ] {
            assert_eq!(parse_room(id), None, "{id:?}");
        }
    }

    #[test]
    fn an_encoded_separator_cannot_forge_another_room() {
        // A project id containing "::user::victim" stays one opaque id.
        let room = tex_room_id("p1::user::victim", "main.tex");
        assert_eq!(
            parse_room(&room),
            Some(Room::Project("p1::user::victim".into()))
        );
    }

    #[test]
    fn builds_the_ids_the_frontend_builds() {
        // encodeURIComponent output, matched byte for byte.
        assert_eq!(
            tex_room_id("p 1", "chapter #2.tex"),
            "proj::p%201::tex::chapter%20%232.tex"
        );
        assert_eq!(user_library_room_id("u1"), "user::u1::library");
        assert_eq!(percent_encode("a-z_A.Z!~*'()é"), "a-z_A.Z!~*'()%C3%A9");
    }

    #[test]
    fn round_trips_any_id() {
        for id in ["p1", "with space", "ünïcödé", "a::b", "100%"] {
            assert_eq!(
                parse_room(&tex_room_id(id, "f")),
                Some(Room::Project(id.into()))
            );
        }
    }
}
