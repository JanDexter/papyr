import { useCallback, useEffect, useState } from 'react';
import {
  addMember, createShareLink, listMembers, listShareLinks, removeMember,
  revokeShareLink, updateMemberRole, ApiError,
  ROLE_LABELS, ROLE_DESCRIPTIONS,
  type Member, type Role, type ShareLink,
} from '../../api/projects';

export interface ShareDialogProps {
  projectId: string;
  projectName: string;
  /** The current user's role — only an owner may change access. */
  myRole: Role;
  onClose: () => void;
}

type GrantableRole = Exclude<Role, 'owner'>;

/**
 * Roles offered in the picker.
 *
 * Commenter is deliberately absent: the role exists in the schema and the
 * permission ordering, but there is no commenting feature yet, so granting
 * it would behave exactly like Viewer while promising more. It stays out of
 * the picker until comments exist — see issue #37. Grants already stored as
 * commenter keep working and still render (see `optionsFor`).
 */
const GRANTABLE: GrantableRole[] = ['viewer', 'editor'];

/** The picker's options, plus the current value when it is a role we no
 * longer offer — otherwise the select would render blank over a real grant. */
function optionsFor(value: GrantableRole): GrantableRole[] {
  return GRANTABLE.includes(value) ? GRANTABLE : [value, ...GRANTABLE];
}

const EXPIRY_CHOICES: { label: string; days: number | null }[] = [
  { label: 'No expiry', days: null },
  { label: '1 day', days: 1 },
  { label: '7 days', days: 7 },
  { label: '30 days', days: 30 },
];

function initials(name: string, email: string): string {
  const source = (name || email || '?').trim();
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return source.slice(0, 2).toUpperCase();
}

function RoleSelect({ value, disabled, onChange }: {
  value: GrantableRole; disabled?: boolean; onChange: (r: GrantableRole) => void;
}) {
  return (
    <select
      className="share-role"
      value={value}
      disabled={disabled}
      onChange={e => onChange(e.target.value as GrantableRole)}
      aria-label="Access level"
    >
      {optionsFor(value).map(r => (
        <option key={r} value={r} title={ROLE_DESCRIPTIONS[r]}>{ROLE_LABELS[r]}</option>
      ))}
    </select>
  );
}

/**
 * Sharing, in the shape people already know from Google Docs: a list of who
 * has access, a box to invite someone by address, and a general-access link.
 *
 * Everything shown here is enforced server-side — the role dropdowns are a
 * convenience, not the boundary.
 */
export function ShareDialog({ projectId, projectName, myRole, onClose }: ShareDialogProps) {
  const isOwner = myRole === 'owner';

  const [members, setMembers] = useState<Member[]>([]);
  const [links, setLinks] = useState<ShareLink[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<GrantableRole>('editor');
  const [inviting, setInviting] = useState(false);

  const [linkRole, setLinkRole] = useState<GrantableRole>('viewer');
  const [linkRequireSignin, setLinkRequireSignin] = useState(true);
  const [linkExpiryDays, setLinkExpiryDays] = useState<number | null>(null);
  const [creatingLink, setCreatingLink] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const memberList = await listMembers(projectId);
      setMembers(memberList);
      // Only an owner may enumerate links; skip the call otherwise rather
      // than showing a 403 to someone who simply can't manage sharing.
      setLinks(isOwner ? await listShareLinks(projectId) : []);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [projectId, isOwner]);

  useEffect(() => { refresh(); }, [refresh]);

  // Escape closes, matching every other modal in the app.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  const handleInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    const email = inviteEmail.trim();
    if (!email) return;
    setInviting(true);
    setError(null);
    setNotice(null);
    try {
      const { pending } = await addMember(projectId, email, inviteRole);
      setInviteEmail('');
      setNotice(pending
        ? `${email} will get access the first time they sign in.`
        : `${email} now has access.`);
      await refresh();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setInviting(false);
    }
  };

  const handleRoleChange = async (member: Member, role: GrantableRole) => {
    setError(null);
    try {
      await updateMemberRole(projectId, member.user_id, role);
      await refresh();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    }
  };

  const handleRemove = async (member: Member) => {
    setError(null);
    try {
      // A pending invite has no account yet, so it is addressed by email.
      await removeMember(projectId, member.pending ? member.email : member.user_id);
      await refresh();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    }
  };

  const handleCreateLink = async () => {
    setCreatingLink(true);
    setError(null);
    try {
      const expiresAt = linkExpiryDays === null
        ? null
        : new Date(Date.now() + linkExpiryDays * 86400_000).toISOString();
      const link = await createShareLink(projectId, {
        role: linkRole,
        requireSignin: linkRequireSignin,
        expiresAt,
      });
      setLinks(prev => [link, ...prev]);
      await copy(link.url);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setCreatingLink(false);
    }
  };

  const handleRevoke = async (token: string) => {
    setError(null);
    try {
      await revokeShareLink(token);
      setLinks(prev => prev.filter(l => l.token !== token));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    }
  };

  const copy = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(url);
      setTimeout(() => setCopied(c => (c === url ? null : c)), 2000);
    } catch {
      setError('Could not copy to the clipboard — select the link and copy it manually.');
    }
  };

  // An anonymous link has no account behind it, so it can never carry write
  // access. Reflect that in the UI instead of letting the server reject it.
  useEffect(() => {
    if (!linkRequireSignin && linkRole === 'editor') setLinkRole('viewer');
  }, [linkRequireSignin, linkRole]);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="share-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={`Share ${projectName}`}
        onClick={e => e.stopPropagation()}
      >
        <header className="share-header">
          <div>
            <h2 className="share-title">Share</h2>
            <p className="share-subtitle">{projectName}</p>
          </div>
          <button className="icon-action" onClick={onClose} aria-label="Close">
            <span className="material-symbols-outlined">close</span>
          </button>
        </header>

        <div className="share-body">
          {isOwner && (
            <form className="share-invite" onSubmit={handleInvite}>
              <input
                type="email"
                value={inviteEmail}
                onChange={e => setInviteEmail(e.target.value)}
                placeholder="Add people by email"
                aria-label="Email address"
                autoFocus
              />
              <RoleSelect value={inviteRole} onChange={setInviteRole} />
              <button type="submit" className="share-btn primary" disabled={inviting || !inviteEmail.trim()}>
                {inviting ? 'Sending…' : 'Invite'}
              </button>
            </form>
          )}

          {error && <div className="share-alert error" role="alert">{error}</div>}
          {notice && <div className="share-alert notice">{notice}</div>}

          <section className="share-section">
            <h3 className="share-section-title">People with access</h3>
            {loading ? (
              <div className="share-empty">Loading…</div>
            ) : members.length === 0 ? (
              <div className="share-empty">Only you.</div>
            ) : (
              <ul className="share-people">
                {members.map(m => (
                  <li key={m.pending ? `invite:${m.email}` : m.user_id} className="share-person">
                    {m.picture
                      ? <img className="share-avatar" src={m.picture} alt="" />
                      : <span className="share-avatar share-avatar-fallback">{initials(m.name, m.email)}</span>}
                    <span className="share-person-text">
                      <span className="share-person-name">
                        {m.name || m.email}
                        {m.pending === 1 && <span className="share-pending">Pending</span>}
                      </span>
                      <span className="share-person-email">{m.email}</span>
                    </span>
                    {m.role === 'owner' ? (
                      <span className="share-owner-tag">Owner</span>
                    ) : isOwner ? (
                      <>
                        <RoleSelect
                          value={m.role as GrantableRole}
                          disabled={m.pending === 1}
                          onChange={r => handleRoleChange(m, r)}
                        />
                        <button
                          className="icon-action share-remove"
                          onClick={() => handleRemove(m)}
                          title="Remove access"
                          aria-label={`Remove ${m.email}`}
                        >
                          <span className="material-symbols-outlined" style={{ fontSize: 16 }}>close</span>
                        </button>
                      </>
                    ) : (
                      <span className="share-owner-tag">{ROLE_LABELS[m.role]}</span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>

          {isOwner && (
            <section className="share-section">
              <h3 className="share-section-title">General access</h3>

              <div className="share-link-config">
                <label className="share-check">
                  <input
                    type="checkbox"
                    checked={linkRequireSignin}
                    onChange={e => setLinkRequireSignin(e.target.checked)}
                  />
                  <span>
                    Require sign-in
                    <small>
                      {linkRequireSignin
                        ? 'Anyone with the link who signs in is added to the list above, so you can change or remove their access later.'
                        : 'Anyone with the link can open it without an account. Read-only, and you cannot revoke one person without revoking the link.'}
                    </small>
                  </span>
                </label>

                <div className="share-link-row">
                  <RoleSelect value={linkRole} onChange={setLinkRole} />
                  <select
                    className="share-role"
                    value={String(linkExpiryDays)}
                    onChange={e => setLinkExpiryDays(e.target.value === 'null' ? null : Number(e.target.value))}
                    aria-label="Link expiry"
                  >
                    {EXPIRY_CHOICES.map(c => (
                      <option key={c.label} value={String(c.days)}>{c.label}</option>
                    ))}
                  </select>
                  <button className="share-btn primary" onClick={handleCreateLink} disabled={creatingLink}>
                    <span className="material-symbols-outlined" style={{ fontSize: 15 }}>link</span>
                    {creatingLink ? 'Creating…' : 'Create link'}
                  </button>
                </div>
              </div>

              {links.length === 0 ? (
                <div className="share-empty">
                  No active links. This document is restricted to the people listed above.
                </div>
              ) : (
                <ul className="share-links">
                  {links.map(l => (
                    <li key={l.token} className="share-link">
                      <span className="material-symbols-outlined share-link-icon">
                        {l.require_signin ? 'lock' : 'public'}
                      </span>
                      <span className="share-link-text">
                        <code className="share-link-url">{l.url}</code>
                        <span className="share-link-meta">
                          {ROLE_LABELS[l.role]}
                          {l.require_signin ? ' · sign-in required' : ' · anyone with the link'}
                          {l.expires_at
                            ? ` · expires ${new Date(l.expires_at).toLocaleDateString()}`
                            : ' · no expiry'}
                        </span>
                      </span>
                      <button className="share-btn" onClick={() => copy(l.url)}>
                        {copied === l.url ? 'Copied' : 'Copy'}
                      </button>
                      <button className="share-btn danger" onClick={() => handleRevoke(l.token)}>
                        Revoke
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {!isOwner && (
            <p className="share-note">
              You have {ROLE_LABELS[myRole].toLowerCase()} access. Only the owner can change sharing.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
