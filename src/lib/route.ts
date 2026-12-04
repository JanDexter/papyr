/**
 * The app's routing, such as it is.
 *
 * There was one hardcoded `pathname === '/auth/callback'` check in App.tsx.
 * Share links add `/d/<token>` and `/p/<projectId>`, which is still far too
 * little to justify a router dependency — this is a pure function over the
 * path plus a helper to navigate without a reload.
 */

export type Route =
  | { kind: 'app' }
  | { kind: 'auth-callback' }
  | { kind: 'share'; token: string }
  | { kind: 'secure-link' }
  | { kind: 'project'; projectId: string };

/** Share tokens are base64url, so the character class is fixed and narrow. */
const SHARE_TOKEN_RE = /^\/d\/([A-Za-z0-9_-]+)\/?$/;
const PROJECT_RE = /^\/p\/([A-Za-z0-9-]+)\/?$/;

/** Read here rather than from p2p/config, which pulls in the whole API layer.
 * Open Core (self-hosted, no account routes) is the default unless opted out
 * via VITE_SELF_HOSTED=0 or VITE_EDITION=hosted. */
const SELF_HOSTED =
  import.meta.env.VITE_SELF_HOSTED !== '0' && import.meta.env.VITE_EDITION !== 'hosted';

export function parseRoute(pathname: string, opts: { selfHosted?: boolean } = {}): Route {
  const selfHosted = opts.selfHosted ?? SELF_HOSTED;
  if (pathname === '/auth/callback') return { kind: 'auth-callback' };
  // `/s#c=…&r=…`: the key is in the fragment, which is not part of the
  // path and is read by the landing page itself (#92).
  if (pathname === '/s' || pathname === '/s/') return { kind: 'secure-link' };

  // Share and project links are served by the hosted service, which a
  // self-hosted install does not have. Its relay answers every path with
  // index.html, so without this a stray /p/ or /d/ link would try to reach
  // that service from a self-hosted page (#101).
  if (selfHosted) return { kind: 'app' };

  const share = SHARE_TOKEN_RE.exec(pathname);
  if (share) return { kind: 'share', token: share[1] };

  const project = PROJECT_RE.exec(pathname);
  if (project) return { kind: 'project', projectId: project[1] };

  return { kind: 'app' };
}

/** Changes the URL without a reload, so opening a shared document doesn't
 * throw away the session that was just established to reach it. */
export function navigate(pathname: string): void {
  window.history.pushState({}, '', pathname);
  window.dispatchEvent(new PopStateEvent('popstate'));
}
