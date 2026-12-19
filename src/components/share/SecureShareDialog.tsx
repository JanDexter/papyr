import { useEffect, useMemo, useState } from 'react';
import {
  buildLink, formatCapability, generateOwnerCapability, parseCapability, secureLinksUnsupportedReason, viewOf,
  type Capability,
} from '../../p2p/capability';
import { appBaseUrl } from '../../p2p/config';
import { capabilityKind, useSecureLinkStore, type SecureLinkRecord } from '../../p2p/linkStore';
import {
  acquireSession, forgetSession, releaseSession, sessionKey, type SecureProjectSession, type SessionSnapshot,
} from '../../p2p/projectSession';
import { ensureMirrorOptions, useSecureSession } from '../../p2p/useSecureSession';
import { joinSecureLink } from '../../p2p/join';
import type { DirectoryEntry, ListInvite, Role } from '../../p2p/membership';
import { api } from '../../api';
import { useAppStore, type TexProject } from '../../store/useAppStore';

export interface SecureShareDialogProps {
  projectId: string;
  projectName: string;
  /** Every file of the project, with the open one taken from the editor. */
  collectContents: () => Promise<Record<string, string>>;
  beforeJoin?: () => Promise<void>;
  onJoined: (project: TexProject) => void;
  onClose: () => void;
}

const DAY = 24 * 60 * 60 * 1000;
const EXPIRY_CHOICES: Array<{ label: string; ms: number }> = [
  { label: 'Never expires', ms: 0 },
  { label: 'Expires in 1 day', ms: DAY },
  { label: 'Expires in 7 days', ms: 7 * DAY },
  { label: 'Expires in 30 days', ms: 30 * DAY },
];

const roleText = (role: string) => (role === 'owner' ? 'Owner' : role === 'editor' ? 'Can edit' : 'Can view');

/**
 * Sharing through end-to-end encrypted rooms (#92, #107).
 *
 * New shares use member access: the owner invites each person with a link
 * of their own, sees who has access, and can remove someone, which locks
 * them out at once and changes the key. The dialog says what removal does
 * not do (take back what they already have). Rooms shared with the older
 * edit/view links keep working and are labelled as such: anyone with one of
 * those links has its access, and nothing can be revoked. Since #37 the UI
 * does not claim a control it does not have.
 */
export function SecureShareDialog({ projectId, projectName, collectContents, beforeJoin, onJoined, onClose }: SecureShareDialogProps) {
  const relayUrl = useSecureLinkStore(s => s.relayUrl);
  const setRelayUrl = useSecureLinkStore(s => s.setRelayUrl);
  const record = useSecureLinkStore(s => s.links[projectId]);
  const setLink = useSecureLinkStore(s => s.setLink);
  const removeLink = useSecureLinkStore(s => s.removeLink);
  const displayName = useAppStore(s => s.collabDisplayName);
  const { session, snapshot, error: sessionError } = useSecureSession(projectId, record);

  const [unsupported, setUnsupported] = useState<string | null>(null);
  const [relayInput, setRelayInput] = useState(relayUrl);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [joinInput, setJoinInput] = useState('');
  const [capability, setCapability] = useState<Capability | null>(null);
  const [confirmMigrate, setConfirmMigrate] = useState(false);

  useEffect(() => { secureLinksUnsupportedReason().then(setUnsupported); }, []);
  useEffect(() => {
    setCapability(null);
    if (record) parseCapability(record.capability).then(setCapability).catch(e => setError(String(e)));
  }, [record?.capability]); // eslint-disable-line react-hooks/exhaustive-deps

  const kind = capabilityKind(record);
  const legacyLinks = useMemo(() => {
    if (!capability || !record || (capability.kind !== 'edit' && capability.kind !== 'view')) return null;
    const base = appBaseUrl(record.relayUrl);
    return {
      edit: capability.kind === 'edit' ? buildLink(base, capability, record.relayUrl) : null,
      view: buildLink(base, viewOf(capability), record.relayUrl),
    };
  }, [capability, record]);

  const relayValid = /^(wss?|https?):\/\/[^\s]+$/i.test(relayInput.trim());

  /** Starts a member-access room for this project, with this device as its
   * owner. Also how a legacy-shared project moves to member access. */
  const startSharing = async (migrating: boolean) => {
    setError(null);
    setBusy(true);
    try {
      const url = (migrating && record ? record.relayUrl : relayInput).trim();
      if (!migrating && url !== relayUrl) setRelayUrl(url);
      const contents = await collectContents();
      // A new room. A legacy room is left as it is, and its links stop
      // showing new edits.
      if (migrating) await forgetSession(projectId);
      const cap = await generateOwnerCapability();
      const next: SecureLinkRecord = {
        capability: formatCapability(cap), relayUrl: url, createdAt: new Date().toISOString(),
      };
      // Seed the room before the editor binds to it, so the files exist when
      // anyone opens an invite.
      const mirror = (name: string, content: string) => api.saveTexFile(projectId, name, content);
      const s = await acquireSession(projectId, next, mirror, { ...(await ensureMirrorOptions()), ownerLabel: displayName || 'Owner' });
      try {
        let timedOut = false;
        await Promise.race([
          (async () => {
            await s.whenSynced();
            // The first member list, with the first content key, has to be
            // on the relay before anything can be written.
            while (!s.client.memberAccess()?.ready && !timedOut) await new Promise(r => setTimeout(r, 50));
          })(),
          new Promise((_, reject) => setTimeout(() => {
            timedOut = true;
            reject(new Error(
              `Could not reach the relay at ${url}. Check the address, and that the relay is running and up to date.`,
            ));
          }, 10000)),
        ]);
        s.seed(projectName, contents);
        if (!(await s.whenIdle())) {
          throw new Error('The relay did not confirm it stored the document. Try again.');
        }
      } catch (e) {
        await forgetSession(projectId);
        throw e;
      }
      setLink(projectId, next);
      // The editor picks the session up from the store change. This hold is
      // let go only after that has had time to happen, so the session is
      // not closed and reopened in between.
      setTimeout(() => { void releaseSession(projectId, sessionKey(next)); }, 2000);
      setConfirmMigrate(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const stop = async () => {
    await forgetSession(projectId);
    removeLink(projectId);
  };

  const join = async () => {
    setError(null);
    setBusy(true);
    try {
      await beforeJoin?.();
      const { project } = await joinSecureLink(joinInput);
      setJoinInput('');
      onJoined(project);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const copy = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(url);
      setTimeout(() => setCopied(c => (c === url ? null : c)), 2000);
    } catch {
      setError('Could not copy to the clipboard. Select the link and copy it by hand.');
    }
  };

  const status = snapshot?.status;
  const statusText = snapshot?.denied ? 'No access'
    : !snapshot ? 'Starting…'
      : status === 'connected' ? (snapshot.synced ? 'Connected to the relay' : 'Loading the document…')
        : status === 'connecting' ? 'Connecting to the relay…'
          : 'Relay unreachable. Edits are kept here and sent when it is back.';

  const ownerLabel = snapshot?.members?.people.find(p => p.role === 'owner')?.label ?? 'the owner';

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="share-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={`Secure link for ${projectName}`}
        onClick={e => e.stopPropagation()}
      >
        <header className="share-header">
          <div>
            <h2 className="share-title">Secure link</h2>
            <p className="share-subtitle">{projectName} · end-to-end encrypted</p>
          </div>
          <button className="icon-action" onClick={onClose} aria-label="Close">
            <span className="material-symbols-outlined">close</span>
          </button>
        </header>

        <div className="share-body">
          <p className="share-note">Secure links share text files only. Images, PDFs and fonts stay on this device. Export a ZIP to include them.</p>
          {unsupported && <div className="share-alert error" role="alert">{unsupported}</div>}
          {error && <div className="share-alert error" role="alert">{error}</div>}
          {sessionError && <div className="share-alert error" role="alert">{sessionError}</div>}
          {snapshot?.denied && <div className="share-alert error" role="alert" data-testid="secure-denied">{snapshot.denied}</div>}
          {snapshot?.warning && <div className="share-alert error" role="alert">{snapshot.warning}</div>}
          {snapshot?.mirrorWarning && <div className="share-alert error" role="alert">{snapshot.mirrorWarning}</div>}

          {record && kind === 'owner' && (
            <OwnerPanel
              session={session}
              record={record}
              statusText={statusText}
              members={snapshot?.members ?? null}
              copied={copied}
              onCopy={copy}
              onError={setError}
              onStop={stop}
            />
          )}

          {record && kind === 'member' && (
            <section className="share-section">
              <h3 className="share-section-title">
                {snapshot?.denied ? 'You no longer have access'
                  : snapshot?.members?.role === 'editor' ? 'You can edit this document'
                    : snapshot?.members?.role === 'viewer' ? 'You can view this document'
                      : 'Checking your access…'}
              </h3>
              <div className="share-empty" data-testid="secure-status">{statusText}</div>
              {snapshot?.members?.role && (
                <p className="share-note" data-testid="secure-role">
                  {roleText(snapshot.members.role)}, as set by {ownerLabel} (the owner). Only the owner can
                  invite people or change access. The relay at <code>{record.relayUrl}</code> stores the
                  document encrypted and cannot read it.
                </p>
              )}
              <div className="share-link-row">
                <button className="share-btn" onClick={stop}>Leave (keep a local copy)</button>
              </div>
            </section>
          )}

          {record && legacyLinks && (kind === 'edit' || kind === 'view') && (
            <section className="share-section">
              <h3 className="share-section-title">
                {kind === 'edit' ? 'Shared with legacy links' : 'You can view this document (legacy link)'}
              </h3>
              <div className="share-empty" data-testid="secure-status">{statusText}</div>
              <ul className="share-links">
                {legacyLinks.edit && (
                  <LinkRow label="Can edit" icon="edit" url={legacyLinks.edit} copied={copied === legacyLinks.edit} onCopy={copy} />
                )}
                <LinkRow label="Can view" icon="visibility" url={legacyLinks.view} copied={copied === legacyLinks.view} onCopy={copy} />
              </ul>
              <p className="share-note">
                These are the older kind of link. Anyone with one has its access, there is no list of
                people, and a link cannot be taken back. The relay at <code>{record.relayUrl}</code> stores
                the document encrypted and cannot read it. It does see when people connect.
              </p>
              <div className="share-link-row">
                {kind === 'edit' && !record.joined && (
                  confirmMigrate ? (
                    <>
                      <button className="share-btn danger" disabled={busy} onClick={() => startSharing(true)}>
                        {busy ? 'Moving…' : 'Move to member access'}
                      </button>
                      <button className="share-btn" onClick={() => setConfirmMigrate(false)}>Cancel</button>
                    </>
                  ) : (
                    <button className="share-btn" onClick={() => setConfirmMigrate(true)}>Switch to member access…</button>
                  )
                )}
                <button className="share-btn" onClick={stop}>
                  {record.joined ? 'Leave (keep a local copy)' : 'Stop sharing from this device'}
                </button>
              </div>
              {confirmMigrate && (
                <p className="share-note">
                  The document moves to a new room with the current text, where you invite each person
                  and can remove them. The old links keep showing the document as it is now, but no later
                  edits. Invite the people who should keep access.
                </p>
              )}
            </section>
          )}

          {!record && (
            <section className="share-section">
              <h3 className="share-section-title">Share with people</h3>
              <div className="settings-field">
                <span className="settings-field-label">Relay</span>
                <input
                  className="settings-input"
                  value={relayInput}
                  onChange={e => setRelayInput(e.target.value)}
                  placeholder="wss://relay.example.org"
                  aria-label="Relay address"
                />
              </div>
              <p className="share-note">
                You invite each person with a link of their own, and can remove them later. The relay
                passes encrypted edits between you and keeps them for whoever joins later. It never has
                the key. Run your own with <code>docker compose up</code> (see <code>docs/self-hosting.md</code>).
              </p>
              <button
                className="share-btn primary"
                disabled={busy || !relayValid || !!unsupported}
                onClick={() => startSharing(false)}
              >
                {busy ? 'Starting…' : 'Start sharing'}
              </button>
            </section>
          )}

          <section className="share-section">
            <h3 className="share-section-title">Join with a link</h3>
            <div className="share-invite">
              <input
                value={joinInput}
                onChange={e => setJoinInput(e.target.value)}
                placeholder="Paste a Papyr link"
                aria-label="Papyr link"
              />
              <button className="share-btn" disabled={busy || !joinInput.trim()} onClick={join}>
                {busy ? 'Opening…' : 'Open'}
              </button>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}

/** The owner's view of a member room (#107): who has access, open invites,
 * a form for a new invite, and removal with what it does and does not do. */
function OwnerPanel({ session, record, statusText, members, copied, onCopy, onError, onStop }: {
  session: SecureProjectSession | null;
  record: SecureLinkRecord;
  statusText: string;
  members: SessionSnapshot['members'];
  copied: string | null;
  onCopy: (url: string) => void;
  onError: (message: string | null) => void;
  onStop: () => void;
}) {
  const [label, setLabel] = useState('');
  const [role, setRole] = useState<Role>('editor');
  const [expiry, setExpiry] = useState(0);
  const [busy, setBusy] = useState(false);
  const [links, setLinks] = useState<Record<string, string>>({});
  const [confirmRemove, setConfirmRemove] = useState<{ id: string; label: string; invite: boolean } | null>(null);

  const base = appBaseUrl(record.relayUrl);
  const ready = !!session && !!members && members.version > 0;

  // Links for open invites are derived from the owner key, so they can be
  // shown again at any time.
  const inviteIds = members?.invites.map(i => i.id).join(',') ?? '';
  useEffect(() => {
    if (!session || !members) return;
    let cancelled = false;
    (async () => {
      const next: Record<string, string> = {};
      for (const inv of members.invites) {
        try {
          next[inv.id] = await session.inviteLink(base, record.relayUrl, inv.id);
        } catch { /* not loaded yet */ }
      }
      if (!cancelled) setLinks(next);
    })();
    return () => { cancelled = true; };
  }, [session, inviteIds, base, record.relayUrl]); // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (fn: () => Promise<void>) => {
    onError(null);
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const createInvite = () => run(async () => {
    if (!session) return;
    await session.createInvite({ role, label, expires: expiry ? Date.now() + expiry : 0 });
    setLabel('');
  });

  const remove = (id: string) => run(async () => {
    if (!session) return;
    await session.removeMember(id);
    setConfirmRemove(null);
  });

  const people = (members?.people ?? []).filter(p => p.role !== 'owner');
  const owner = members?.people.find(p => p.role === 'owner');

  return (
    <>
      <section className="share-section">
        <h3 className="share-section-title">People with access</h3>
        <div className="share-empty" data-testid="secure-status">{statusText}</div>
        <ul className="share-links" data-testid="secure-members">
          <li className="share-link">
            <span className="material-symbols-outlined share-link-icon">shield_person</span>
            <span className="share-link-text">
              <span className="share-member-name">{owner?.label ?? 'You'} (you)</span>
              <span className="share-link-meta">Owner</span>
            </span>
          </li>
          {people.map((p: DirectoryEntry) => (
            <li className="share-link" key={p.id} data-testid="secure-member">
              <span className="material-symbols-outlined share-link-icon">{p.role === 'editor' ? 'edit' : 'visibility'}</span>
              <span className="share-link-text">
                <span className="share-member-name">{p.label}</span>
                <span className="share-link-meta">
                  {roleText(p.role)}{p.pending ? ' · joined, being added to the list' : ''}
                </span>
              </span>
              <button
                className="share-btn"
                disabled={busy}
                onClick={() => setConfirmRemove({ id: p.id, label: p.label, invite: false })}
              >
                Remove…
              </button>
            </li>
          ))}
          {members?.invites.map((inv: ListInvite) => (
            <li className="share-link" key={inv.id} data-testid="secure-invite">
              <span className="material-symbols-outlined share-link-icon">mail</span>
              <span className="share-link-text">
                <span className="share-link-url" title={links[inv.id]}>{links[inv.id] ?? 'Preparing link…'}</span>
                <span className="share-link-meta">
                  Invite for {inv.label} · {roleText(inv.role)} · not opened yet
                  {inv.expires ? ` · expires ${new Date(inv.expires).toLocaleString()}` : ''}
                  {inv.expires && inv.expires < Date.now() ? ' (expired)' : ''}
                </span>
              </span>
              {links[inv.id] && (
                <button className="share-btn" onClick={() => onCopy(links[inv.id])}>
                  {copied === links[inv.id] ? 'Copied' : 'Copy'}
                </button>
              )}
              <button
                className="share-btn"
                disabled={busy}
                onClick={() => setConfirmRemove({ id: inv.id, label: inv.label, invite: true })}
              >
                Cancel…
              </button>
            </li>
          ))}
        </ul>

        {confirmRemove && (
          <div className="share-alert" role="alertdialog" aria-label={`Remove ${confirmRemove.label}`}>
            <p className="share-note">
              {confirmRemove.invite
                ? <>Cancel the invite for <strong>{confirmRemove.label}</strong>? The link stops working. </>
                : <>Remove <strong>{confirmRemove.label}</strong>? They are disconnected now and cannot connect again. </>}
              The document then gets a new key, so nothing written from now on can be read with what
              they hold. <strong>It cannot take back what they already have:</strong> the copy on their
              device, with everything written so far, stays theirs.
            </p>
            <div className="share-link-row">
              <button className="share-btn danger" disabled={busy} onClick={() => remove(confirmRemove.id)}>
                {busy ? 'Removing…' : confirmRemove.invite ? 'Cancel invite' : `Remove ${confirmRemove.label}`}
              </button>
              <button className="share-btn" onClick={() => setConfirmRemove(null)}>Keep</button>
            </div>
          </div>
        )}
      </section>

      <section className="share-section">
        <h3 className="share-section-title">Invite someone</h3>
        <div className="settings-field">
          <span className="settings-field-label">Who is it for?</span>
          <input
            className="settings-input"
            value={label}
            maxLength={60}
            onChange={e => setLabel(e.target.value)}
            placeholder="Name, as others will see it"
            aria-label="Invite for"
          />
        </div>
        <div className="share-link-row">
          <select className="settings-input" value={role} onChange={e => setRole(e.target.value as Role)} aria-label="Invite role">
            <option value="editor">Can edit</option>
            <option value="viewer">Can view</option>
          </select>
          <select className="settings-input" value={expiry} onChange={e => setExpiry(Number(e.target.value))} aria-label="Invite expiry">
            {EXPIRY_CHOICES.map(c => <option key={c.ms} value={c.ms}>{c.label}</option>)}
          </select>
          <button className="share-btn primary" disabled={busy || !ready || !label.trim()} onClick={createInvite}>
            {busy ? 'Working…' : 'Create invite'}
          </button>
        </div>
        <p className="share-note">
          Each invite is for one person and works once: whoever opens it first gets the access, so send
          it to them privately. Others see the name you give here, not one they pick. The relay
          at <code>{record.relayUrl}</code> stores the document encrypted and cannot read it. It does see
          when people connect, and roughly how much they send.
        </p>
        <div className="share-link-row">
          <button className="share-btn" onClick={onStop}>Stop sharing from this device</button>
        </div>
      </section>
    </>
  );
}

function LinkRow({ label, icon, url, copied, onCopy }: {
  label: string; icon: string; url: string; copied: boolean; onCopy: (url: string) => void;
}) {
  return (
    <li className="share-link">
      <span className="material-symbols-outlined share-link-icon">{icon}</span>
      <span className="share-link-text">
        <span className="share-link-url" title={url}>{url}</span>
        <span className="share-link-meta">{label}</span>
      </span>
      <button className="share-btn" onClick={() => onCopy(url)}>{copied ? 'Copied' : 'Copy'}</button>
    </li>
  );
}
