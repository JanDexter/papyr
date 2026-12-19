/**
 * One secure-link session per LaTeX project (#92).
 *
 * Unlike the old per-file rooms, a project is one Y.Doc in one room:
 *
 *   meta  : Y.Map    { name }
 *   files : Y.Map    filename -> true      which files exist
 *   f:<filename> : Y.Text                  each file's content
 *
 * Someone who opens a link learns every file from `files`. With a room per
 * file, they would have had no way to find out which rooms exist. File
 * texts are top-level types keyed by name, so two editors who create the
 * same file at once get one merged text rather than one overwriting the
 * other.
 *
 * Remote changes are mirrored into the project's ordinary local files.
 * Compiling (pdflatex on desktop) and everything else that reads files
 * needs no changes.
 */
import * as Y from 'yjs';
import { isBinaryAssetName } from '../lib/projectZip';
import { Awareness } from 'y-protocols/awareness';
import { parseCapability } from './capability';
import { SecureSyncClient, type SecureSyncStatus } from './SecureSyncClient';
import { deleteDocState, loadDocState, saveDocState } from './localState';
import type { SecureLinkRecord } from './linkStore';
import { guardRemoteAwareness } from './peerIdentity';
import type { MembershipView } from './memberAccess';
import type { Role } from './membership';

/**
 * Filenames that arrive from other peers are checked before they touch
 * local storage. The desktop side also confines paths to the project
 * (#21), but a name like `__proto__` or `../x` has no business in the file
 * list anywhere.
 */
const SEGMENT = '[A-Za-z0-9_][A-Za-z0-9_.\\- ]{0,99}';
const FILENAME_RE = new RegExp(`^${SEGMENT}(/${SEGMENT}){0,4}$`);
export function isSafeFilename(name: string): boolean {
  // Windows drops a trailing space or dot from a name, so `main.tex ` and
  // `main.tex` would be one file on disk while the room holds two (#101).
  return FILENAME_RE.test(name)
    && !name.split('/').some(seg => seg === '..' || seg.endsWith('.') || seg.endsWith(' '))
    && name !== '__proto__';
}

/**
 * How much of a room this device will copy into local storage (#101).
 *
 * Every room file is mirrored into the project's local files. The web
 * build used to keep those in one localStorage entry (about 5 MB per origin),
 * hence this small default. They are in IndexedDB now (#109), and the web
 * build passes limits sized from the browser's storage estimate
 * (lib/storageBudget.ts); this default only applies when no limits are given.
 * The desktop app writes to disk and passes larger limits.
 */
export interface MirrorLimits {
  /** Total characters across all mirrored files. */
  maxBytes: number;
  maxFiles: number;
}
export const WEB_MIRROR_LIMITS: MirrorLimits = { maxBytes: 4 * 1024 * 1024, maxFiles: 200 };
export const DESKTOP_MIRROR_LIMITS: MirrorLimits = { maxBytes: 64 * 1024 * 1024, maxFiles: 2000 };

export interface SessionOptions {
  limits?: MirrorLimits;
  /** The owner's own label in a new member room's first list (#107). */
  ownerLabel?: string;
}

function isQuotaError(e: unknown): boolean {
  return (e instanceof DOMException && (e.name === 'QuotaExceededError' || e.code === 22))
    || (e instanceof Error && e.name === 'StorageFullError');
}

export interface SessionSnapshot {
  status: SecureSyncStatus;
  synced: boolean;
  canWrite: boolean;
  files: string[];
  warning: string | null;
  /** Set when some of the room could not be saved on this device (#101). */
  mirrorWarning: string | null;
  /** Member rooms (#107): who has access, as the owner's signed list says. */
  members: MembershipView | null;
  /** Member rooms: why the relay no longer lets this device in. */
  denied: string | null;
}

export type FileMirror = (filename: string, content: string) => Promise<void>;

export class SecureProjectSession {
  readonly doc = new Y.Doc();
  readonly awareness = new Awareness(this.doc);
  readonly files: Y.Map<boolean> = this.doc.getMap('files');
  readonly meta: Y.Map<string> = this.doc.getMap('meta');
  readonly client: SecureSyncClient;

  private state: SessionSnapshot;
  private listeners = new Set<(s: SessionSnapshot) => void>();
  private syncedWaiters: Array<() => void> = [];
  private pending: readonly Uint8Array[] = [];
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private mirrorTimer: ReturnType<typeof setTimeout> | null = null;
  private mirrorQueue: Promise<void> = Promise.resolve();
  private mirrored = new Map<string, string>();
  /** Lower-cased name -> the spelling this device accepted first (#101). */
  private canonical = new Map<string, string>();
  private refusedTwins = new Set<string>();
  private destroyed = false;
  private listFrame: Uint8Array | undefined;

  private constructor(
    readonly projectId: string,
    record: SecureLinkRecord,
    capability: Awaited<ReturnType<typeof parseCapability>>,
    restored: { state?: Uint8Array; pending?: Uint8Array[]; listFrame?: Uint8Array },
    private readonly mirror: FileMirror,
    private readonly limits: MirrorLimits = WEB_MIRROR_LIMITS,
    ownerLabel?: string,
  ) {
    this.listFrame = restored.listFrame;
    // Before the client exists and before any editor binds: every remote
    // `user` is rewritten to safe values ahead of y-codemirror reading its
    // colour into a style attribute (#101).
    guardRemoteAwareness(this.awareness);
    this.state = {
      status: 'disconnected', synced: false, canWrite: false, files: [], warning: null, mirrorWarning: null,
      members: null, denied: null,
    };
    this.client = new SecureSyncClient({
      relayUrl: record.relayUrl,
      capability,
      doc: this.doc,
      awareness: this.awareness,
      restored,
      ownerLabel,
      // The role can change while the session runs (#107): an editor the
      // owner removes is locked out, and the editor is locked with it.
      onMembership: (members, listFrame) => {
        if (listFrame) this.listFrame = listFrame;
        this.update({ members, canWrite: this.client.canWrite });
        this.scheduleSave();
      },
      onDenied: denied => this.update({ denied, canWrite: false }),
      onStatusChange: status => this.update({ status }),
      onSynced: () => {
        this.update({ synced: true });
        for (const w of this.syncedWaiters.splice(0)) w();
      },
      onWarning: warning => this.update({ warning }),
      onPendingChange: pending => {
        this.pending = pending.slice();
        this.scheduleSave();
      },
    });
    this.files.observe(() => this.update({ files: this.fileNames() }));
    this.doc.on('update', () => {
      this.scheduleSave();
      this.scheduleMirror();
    });
    this.state.files = this.fileNames();
    this.state.canWrite = this.client.canWrite;
  }

  static async open(
    projectId: string, record: SecureLinkRecord, mirror: FileMirror, options: SessionOptions = {},
  ): Promise<SecureProjectSession> {
    const capability = await parseCapability(record.capability);
    const restored = await loadDocState(stateKey(projectId));
    const session = new SecureProjectSession(
      projectId, record, capability, restored, mirror, options.limits, options.ownerLabel,
    );
    session.client.connect();
    return session;
  }

  /** Whether this device may change the document right now. */
  get canWrite(): boolean {
    return this.client.canWrite;
  }

  // ── Member access, owner side (#107) ──────────────────────────────────

  private ownerAccess() {
    const access = this.client.memberAccess();
    if (!access?.isOwner) throw new Error('Only the owner of this document can change who has access.');
    if (!access.list) throw new Error('The member list has not loaded yet. Check the connection to the relay.');
    return access;
  }

  /** Creates a one-person invite. Returns its id; `inviteLink` gives the link. */
  async createInvite(opts: { role: Role; label: string; expires: number }): Promise<string> {
    this.ownerAccess();
    const id = await this.client.changeList(async a => {
      const r = await a.invite(opts);
      return { frame: r.frame, result: r.inviteId };
    });
    if (!id) throw new Error('The invite was not created.');
    return id;
  }

  inviteLink(appBase: string, relayUrl: string, inviteId: string): Promise<string> {
    return this.ownerAccess().inviteLink(appBase, relayUrl, inviteId);
  }

  /** Removes a member or cancels an invite. The relay disconnects them at
   * once, and the content key changes, so later edits are not readable
   * with anything they hold. */
  async removeMember(entryId: string): Promise<void> {
    this.ownerAccess();
    await this.client.changeList(async a => ({ frame: await a.remove(entryId), result: true }));
  }

  text(filename: string): Y.Text {
    return this.doc.getText(`f:${filename}`);
  }

  /**
   * The room's files that this device will show and write. Two names that
   * differ only in case are one file on Windows and macOS, so writing both
   * would let the second silently overwrite the first. The spelling seen
   * first on this device wins and the twin is left out (#101).
   */
  fileNames(): string[] {
    // Older peers may have registered an asset as empty Y.Text. Never
    // mirror that placeholder over the original bytes on this device.
    const names = Array.from(this.files.keys()).filter(n => isSafeFilename(n) && !isBinaryAssetName(n)).sort();
    const present = new Set(names);
    for (const [key, owner] of this.canonical) if (!present.has(owner)) this.canonical.delete(key);
    const out: string[] = [];
    for (const name of names) {
      const key = name.toLowerCase();
      const owner = this.canonical.get(key);
      if (owner === undefined) this.canonical.set(key, name);
      else if (owner !== name) {
        if (!this.refusedTwins.has(name)) {
          this.refusedTwins.add(name);
          console.warn(`[secure] ignoring "${name}": it differs from "${owner}" only in case`);
        }
        continue;
      }
      out.push(name);
    }
    return out;
  }

  hasFile(filename: string): boolean {
    return this.files.has(filename);
  }

  private caseTwinOf(filename: string): string | undefined {
    const key = filename.toLowerCase();
    return Array.from(this.files.keys()).find(n => n !== filename && n.toLowerCase() === key);
  }

  /** Registers a file and, if it is new to the room, its content. Editors only. */
  addFile(filename: string, content = ''): void {
    if (!this.canWrite || !isSafeFilename(filename) || isBinaryAssetName(filename)) return;
    const twin = this.caseTwinOf(filename);
    if (twin) {
      console.warn(`[secure] not adding "${filename}": the project already has "${twin}" (#101)`);
      return;
    }
    this.doc.transact(() => {
      if (!this.files.has(filename)) {
        const text = this.text(filename);
        if (text.length === 0 && content) text.insert(0, content);
        this.files.set(filename, true);
      }
    });
  }

  /** Puts a local project into the room: its name and every file that
   * the room does not have yet. */
  seed(name: string, contents: Record<string, string>): void {
    if (!this.canWrite) return;
    this.doc.transact(() => {
      if (!this.meta.get('name')) this.meta.set('name', name);
      for (const [filename, content] of Object.entries(contents)) this.addFile(filename, content);
    });
  }

  whenSynced(): Promise<void> {
    if (this.state.synced) return Promise.resolve();
    return new Promise(resolve => this.syncedWaiters.push(resolve));
  }

  /** Resolves once the relay has acknowledged every local edit, or after
   * `ms` regardless. */
  async whenIdle(ms = 10000): Promise<boolean> {
    const start = Date.now();
    while (this.client.pendingCount() > 0) {
      if (Date.now() - start > ms || this.destroyed) return false;
      await new Promise(r => setTimeout(r, 50));
    }
    return true;
  }

  getSnapshot(): SessionSnapshot {
    return this.state;
  }

  subscribe(listener: (s: SessionSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private update(patch: Partial<SessionSnapshot>) {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l(this.state);
  }

  private scheduleSave() {
    if (this.saveTimer || this.destroyed) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.saveNow();
    }, 400);
  }

  private saveNow(): Promise<void> {
    return saveDocState(stateKey(this.projectId), {
      state: Y.encodeStateAsUpdate(this.doc),
      pending: this.pending.slice(),
      listFrame: this.listFrame,
    });
  }

  private scheduleMirror() {
    if (this.mirrorTimer || this.destroyed) return;
    this.mirrorTimer = setTimeout(() => {
      this.mirrorTimer = null;
      void this.mirrorNow();
    }, 600);
  }

  /**
   * Writes every file whose room text differs from what was last written,
   * up to this device's limits. Files past the limits stay in the room but
   * are not copied locally, and the snapshot says so rather than failing
   * silently (#101).
   */
  mirrorNow(): Promise<void> {
    // A final flush during deletion must wait for any earlier disk writes.
    const next = this.mirrorQueue.then(() => this.writeMirror());
    this.mirrorQueue = next.catch(() => {});
    return next;
  }

  private async writeMirror(): Promise<void> {
    if (!this.state.synced) return; // a half-replayed doc is not worth writing
    let files = 0;
    let bytes = 0;
    const skipped: string[] = [];
    let storageError: string | null = null;
    // Files already on this device keep their place, so a newcomer cannot
    // push them out of the budget.
    const names = this.fileNames();
    const ordered = [...names.filter(n => this.mirrored.has(n)), ...names.filter(n => !this.mirrored.has(n))];
    for (const name of ordered) {
      const content = this.text(name).toString();
      if (files + 1 > this.limits.maxFiles || bytes + content.length > this.limits.maxBytes) {
        skipped.push(name);
        continue;
      }
      files += 1;
      bytes += content.length;
      if (this.mirrored.get(name) === content) continue;
      try {
        await this.mirror(name, content);
        this.mirrored.set(name, content);
      } catch (e) {
        console.warn(`[secure] could not save ${name}:`, e);
        storageError = isQuotaError(e)
          ? `This device's browser storage is full, so "${name}" and possibly other shared files were not saved here. The shared copy is unaffected.`
          : `"${name}" could not be saved on this device: ${e instanceof Error ? e.message : String(e)}`;
      }
    }
    const limitWarning = skipped.length
      ? `This shared project is larger than this device keeps (${this.limits.maxFiles} files, `
        + `${Math.round(this.limits.maxBytes / (1024 * 1024))} MB). ${skipped.length} file(s), such as "${skipped[0]}", `
        + 'are not saved on this device. They are still in the shared project.'
      : null;
    const mirrorWarning = storageError ?? limitWarning;
    if (mirrorWarning !== this.state.mirrorWarning) this.update({ mirrorWarning });
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    if (this.mirrorTimer) clearTimeout(this.mirrorTimer);
    this.client.destroy();
    this.awareness.destroy();
    await this.saveNow().catch(() => {});
    await this.mirrorNow().catch(() => {});
    this.listeners.clear();
  }
}

/** One saved doc per project. Changing a project's link goes through
 * `forgetSession`, which deletes it, so the key does not need the link. */
function stateKey(projectId: string): string {
  return `project:${projectId}`;
}

// ── Registry ────────────────────────────────────────────────────────────
// A session outlives file switches inside the editor. The editor and the
// share dialog hold the same one, counted, and it closes when the last
// holder lets go.

interface Entry { key: string; ready: Promise<SecureProjectSession>; refs: number }
const sessions = new Map<string, Entry>();

export function sessionKey(record: SecureLinkRecord): string {
  return `${record.capability}@${record.relayUrl}`;
}

function destroyEntry(entry: Entry) {
  void entry.ready.then(s => s.destroy()).catch(() => {});
}

export function acquireSession(
  projectId: string, record: SecureLinkRecord, mirror: FileMirror, options: SessionOptions = {},
): Promise<SecureProjectSession> {
  const key = sessionKey(record);
  const existing = sessions.get(projectId);
  if (existing && existing.key === key) {
    existing.refs += 1;
    return existing.ready;
  }
  // The project's link changed under its holders. The old session goes
  // now; their own release of it is then a no-op.
  if (existing) destroyEntry(existing);
  const entry: Entry = { key, ready: SecureProjectSession.open(projectId, record, mirror, options), refs: 1 };
  sessions.set(projectId, entry);
  entry.ready.catch(() => {
    if (sessions.get(projectId) === entry) sessions.delete(projectId);
  });
  return entry.ready;
}

/** Lets go of a session. `key` keeps a holder of an old link from closing
 * the session that replaced it. */
export async function releaseSession(projectId: string, key?: string): Promise<void> {
  const entry = sessions.get(projectId);
  if (!entry || (key !== undefined && entry.key !== key)) return;
  entry.refs -= 1;
  if (entry.refs > 0) return;
  sessions.delete(projectId);
  await entry.ready.then(s => s.destroy()).catch(() => {});
}

/** Stops sharing on this device and drops the local copy of the room's
 * doc. The project's files stay. */
export async function forgetSession(projectId: string): Promise<void> {
  const entry = sessions.get(projectId);
  if (entry) {
    sessions.delete(projectId);
    await entry.ready.then(s => s.destroy()).catch(() => {});
  }
  await deleteDocState(stateKey(projectId));
}
