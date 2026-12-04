//! Roles and what they permit.
//!
//! The authorisation boundary is a membership lookup: the token says who you
//! are, the store says what you may do. This module is the "what you may do"
//! half, and it lives in the core crate because three places need the same
//! answer — the Worker checking a scoped token before admitting a WebSocket,
//! the Lambdas checking a request, and the frontend deciding whether to show
//! an editor or a read-only view.
//!
//! Wasm-safe by construction: no I/O and no cloud SDK types, so the browser
//! build can use it. Cloud persistence layers that read these roles live in
//! `papyr-pro`, keeping `papyr-core` clean for `wasm32-unknown-unknown`.

use serde::{Deserialize, Serialize};

/// What a person may do with a project.
///
/// Ordered by privilege, so comparisons are a numeric test rather than a
/// chain of matches that has to be kept consistent at every call site.
#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Viewer,
    Commenter,
    Editor,
    Owner,
}

impl Role {
    /// Privilege rank. Higher is more.
    fn rank(self) -> u8 {
        match self {
            Role::Viewer => 0,
            Role::Commenter => 1,
            Role::Editor => 2,
            Role::Owner => 3,
        }
    }

    /// Whether this role carries at least `minimum`'s privilege.
    pub fn at_least(self, minimum: Role) -> bool {
        self.rank() >= minimum.rank()
    }

    /// Whether this role may change the document.
    ///
    /// Commenter sits below this deliberately. There is no commenting feature
    /// yet, so the role is not offered in the share dialog, but grants that
    /// already carry it must keep resolving — which is why it stays in the
    /// enum rather than being removed.
    pub fn can_write(self) -> bool {
        self.at_least(Role::Editor)
    }

    /// Whether this role can be granted to someone else.
    ///
    /// Ownership is not transferable through sharing, so it is excluded: a
    /// share link or invite that conferred Owner would let the recipient
    /// remove the person who created it.
    pub fn is_grantable(self) -> bool {
        self != Role::Owner
    }

    /// The wire form, matching the `serde` representation and the strings
    /// stored in the database.
    pub fn as_str(self) -> &'static str {
        match self {
            Role::Viewer => "viewer",
            Role::Commenter => "commenter",
            Role::Editor => "editor",
            Role::Owner => "owner",
        }
    }

    /// Parses the wire form, rejecting anything else.
    ///
    /// Returns `None` rather than defaulting: a role that cannot be read is
    /// not a viewer, it is a bug or a tampered record, and silently granting
    /// read access to either would be wrong.
    pub fn parse(value: &str) -> Option<Role> {
        match value {
            "viewer" => Some(Role::Viewer),
            "commenter" => Some(Role::Commenter),
            "editor" => Some(Role::Editor),
            "owner" => Some(Role::Owner),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranks_by_privilege() {
        assert!(Role::Owner.at_least(Role::Editor));
        assert!(Role::Editor.at_least(Role::Commenter));
        assert!(Role::Commenter.at_least(Role::Viewer));
    }

    #[test]
    fn every_role_satisfies_itself() {
        for role in [Role::Viewer, Role::Commenter, Role::Editor, Role::Owner] {
            assert!(role.at_least(role), "{:?} should satisfy itself", role);
        }
    }

    #[test]
    fn a_lower_role_does_not_satisfy_a_higher_one() {
        assert!(!Role::Viewer.at_least(Role::Commenter));
        assert!(!Role::Commenter.at_least(Role::Editor));
        assert!(!Role::Editor.at_least(Role::Owner));
    }

    #[test]
    fn only_editors_and_owners_may_write() {
        assert!(Role::Owner.can_write());
        assert!(Role::Editor.can_write());
        // Commenter must not write. There is no commenting feature, so the
        // role currently behaves as a viewer, and the share dialog does not
        // offer it - but a stored grant must still resolve to read-only.
        assert!(!Role::Commenter.can_write());
        assert!(!Role::Viewer.can_write());
    }

    #[test]
    fn ownership_is_not_grantable() {
        // A share link conferring Owner would let the recipient remove the
        // person who created it.
        assert!(!Role::Owner.is_grantable());
        assert!(Role::Editor.is_grantable());
        assert!(Role::Commenter.is_grantable());
        assert!(Role::Viewer.is_grantable());
    }

    #[test]
    fn round_trips_through_the_wire_form() {
        for role in [Role::Viewer, Role::Commenter, Role::Editor, Role::Owner] {
            assert_eq!(Role::parse(role.as_str()), Some(role));
        }
    }

    #[test]
    fn rejects_an_unknown_role_rather_than_defaulting() {
        // Defaulting to Viewer would grant read access to a tampered or
        // corrupt record.
        assert_eq!(Role::parse("admin"), None);
        assert_eq!(Role::parse("Owner"), None);
        assert_eq!(Role::parse(""), None);
    }

    #[test]
    fn serialises_as_the_lowercase_wire_form() {
        assert_eq!(serde_json::to_string(&Role::Editor).unwrap(), r#""editor""#);
        assert_eq!(
            serde_json::from_str::<Role>(r#""commenter""#).unwrap(),
            Role::Commenter
        );
    }

    #[test]
    fn ordering_matches_privilege() {
        let mut roles = [Role::Owner, Role::Viewer, Role::Editor, Role::Commenter];
        roles.sort();
        assert_eq!(
            roles,
            [Role::Viewer, Role::Commenter, Role::Editor, Role::Owner]
        );
    }
}
