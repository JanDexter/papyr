import { useEffect, useState } from 'react';
import { redeemShareLink, ApiError, type RedeemResult } from '../../api/projects';
import { useAppStore } from '../../store/useAppStore';

export interface ShareLandingProps {
  token: string;
  /** Called once access is granted, with the project to open. */
  onOpen: (result: RedeemResult) => void;
}

type State =
  | { kind: 'redeeming' }
  | { kind: 'needs-signin' }
  | { kind: 'error'; message: string };

/**
 * Landing page for a `/d/<token>` share link.
 *
 * Redemption is attempted immediately: an anonymous link resolves straight
 * to a scoped read-only token, while a sign-in-required link comes back with
 * a 401 and prompts, then retries. The token is never trusted client-side —
 * the server decides what it grants.
 */
export function ShareLanding({ token, onOpen }: ShareLandingProps) {
  const [state, setState] = useState<State>({ kind: 'redeeming' });
  const signIn = useAppStore(s => s.signIn);
  const isSigningIn = useAppStore(s => s.isSigningIn);

  const attempt = async () => {
    setState({ kind: 'redeeming' });
    try {
      onOpen(await redeemShareLink(token));
    } catch (e) {
      if (e instanceof ApiError && (e.requiresSignin || e.status === 401)) {
        setState({ kind: 'needs-signin' });
        return;
      }
      setState({ kind: 'error', message: e instanceof ApiError ? e.message : String(e) });
    }
  };

  useEffect(() => { attempt(); }, [token]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleSignIn = async () => {
    try {
      await signIn();
      await attempt();
    } catch (e) {
      setState({ kind: 'error', message: String(e) });
    }
  };

  return (
    <div className="share-landing">
      <div className="share-landing-card">
        <span className="topnav-logo">
          <img src="/papyr_icon.svg" alt="" className="topnav-logo-icon" width={26} height={26} />
          Papyr
        </span>

        {state.kind === 'redeeming' && (
          <>
            <div className="spinner" />
            <p className="share-landing-text">Opening the shared document…</p>
          </>
        )}

        {state.kind === 'needs-signin' && (
          <>
            <span className="material-symbols-outlined share-landing-icon">lock</span>
            <h1 className="share-landing-title">Sign in to open this document</h1>
            <p className="share-landing-text">
              This link is restricted. Sign in with your Ateneo de Davao account to continue.
            </p>
            <button className="share-btn primary" onClick={handleSignIn} disabled={isSigningIn}>
              {isSigningIn ? 'Signing in…' : 'Sign in with Google'}
            </button>
          </>
        )}

        {state.kind === 'error' && (
          <>
            <span className="material-symbols-outlined share-landing-icon error">link_off</span>
            <h1 className="share-landing-title">This link isn't available</h1>
            <p className="share-landing-text">{state.message}</p>
            <p className="share-landing-hint">
              It may have been revoked, expired, or never existed. Ask whoever shared it for a new one.
            </p>
            <a className="share-btn" href="/">Go to Papyr</a>
          </>
        )}
      </div>
    </div>
  );
}
