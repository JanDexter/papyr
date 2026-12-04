import { useEffect, useState } from 'react';
import { api, isTauri } from '../api';
import {
  acquireSession, releaseSession, sessionKey, DESKTOP_MIRROR_LIMITS, WEB_MIRROR_LIMITS,
  type SecureProjectSession, type SessionSnapshot,
} from './projectSession';
import type { SecureLinkRecord } from './linkStore';
import { webMirrorLimits } from '../lib/storageBudget';

/** How much of a room this device keeps locally (#101): the desktop app
 * writes to disk. The web build keeps project files in IndexedDB (#109), so
 * its limits come from the browser's storage estimate; see
 * `ensureMirrorOptions`. */
export const mirrorOptions = { limits: isTauri ? DESKTOP_MIRROR_LIMITS : WEB_MIRROR_LIMITS };

let ready: Promise<typeof mirrorOptions> | null = null;

/** Settles the web limits before a session is created, since a session keeps
 * the limits it was made with. Lazy rather than at import: it asks for
 * persistent storage, which some browsers show as a prompt, and that should
 * come when someone uses a secure link, not on every page load (#109). */
export function ensureMirrorOptions(): Promise<typeof mirrorOptions> {
  if (!ready) {
    ready = isTauri
      ? Promise.resolve(mirrorOptions)
      : webMirrorLimits().then(limits => { mirrorOptions.limits = limits; return mirrorOptions; }, () => mirrorOptions);
  }
  return ready;
}

/** Holds the secure session for a project while the calling component is
 * mounted, and re-renders on status, file-list and warning changes. */
export function useSecureSession(projectId: string | null, record: SecureLinkRecord | undefined) {
  const [session, setSession] = useState<SecureProjectSession | null>(null);
  const [snapshot, setSnapshot] = useState<SessionSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);

  const capability = record?.capability;
  const relayUrl = record?.relayUrl;

  useEffect(() => {
    setSession(null);
    setSnapshot(null);
    setError(null);
    if (!projectId || !record) return;
    let cancelled = false;
    let unsubscribe = () => {};
    const key = sessionKey(record);
    // Acquire only once the limits are known, and release only what was
    // acquired: the effect can be torn down while the estimate is pending
    // (#109), and a release without its acquire would unbalance the count.
    let acquired = false;
    ensureMirrorOptions()
      .then(options => {
        if (cancelled) return null;
        acquired = true;
        return acquireSession(projectId, record, (name, content) => api.saveTexFile(projectId, name, content), options);
      })
      .then(s => {
        if (!s || cancelled) return;
        setSession(s);
        setSnapshot(s.getSnapshot());
        unsubscribe = s.subscribe(setSnapshot);
      })
      .catch(e => { if (!cancelled) setError(e instanceof Error ? e.message : String(e)); });
    return () => {
      cancelled = true;
      unsubscribe();
      if (acquired) void releaseSession(projectId, key);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, capability, relayUrl]);

  return { session, snapshot, error };
}
