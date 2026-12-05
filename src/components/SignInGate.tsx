import { useState } from 'react';
import { useAppStore } from '../store/useAppStore';
import { hasHostedService, NO_HOSTED_SERVICE } from '../lib/hostedService';

/**
 * What the web app shows to someone who is not signed in (#87).
 *
 * The web build used to open for anyone: the dashboard, library and editor
 * all rendered, backed by the browser's own storage, and a share link could
 * admit an anonymous guest. Production is not to be usable without an
 * account, so in the browser nothing but this is rendered until there is a
 * signed-in user.
 *
 * This is presentation. What protects data is that every API route verifies
 * a session token; hiding the app is not a substitute for that, and nothing
 * here should be read as one.
 *
 * The desktop build never shows this. It is local-first and works offline;
 * its cloud features ask for a session when they are used.
 */
export function SignInGate({ restoring = false }: { restoring?: boolean }) {
  const signIn = useAppStore(s => s.signIn);
  const isSigningIn = useAppStore(s => s.isSigningIn);
  const [error, setError] = useState<string | null>(null);

  const handleSignIn = async () => {
    setError(null);
    try {
      await signIn();
    } catch (e) {
      // The server's reason, as given. An account that is not on the
      // allowlist is refused there, and saying so is more use than a
      // generic failure.
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="share-landing" data-testid="sign-in-gate">
      <div className="share-landing-card">
        <span className="topnav-logo">
          <img src="/papyr_icon.svg" alt="" className="topnav-logo-icon" width={28} height={28} />
          Papyr
        </span>

        {restoring ? (
          // A stored session may be about to be restored. Showing the
          // sign-in button for that moment would invite a second sign-in;
          // showing the app would be the thing this gate exists to prevent.
          <>
            <div className="spinner" />
            <p>Checking your session…</p>
          </>
        ) : (
          <>
            <h2>Sign in to continue</h2>
            <p>
              Papyr on the web needs an account. Access is limited to approved
              accounts.
            </p>
            {/* With no hosted service configured (#101) there is nothing to
                sign in to; an enabled button would only fail. */}
            {!hasHostedService && <p role="alert">{NO_HOSTED_SERVICE}</p>}
            <button className="btn-compile" onClick={handleSignIn} disabled={isSigningIn || !hasHostedService}>
              {isSigningIn ? 'Signing in…' : 'Sign in with Google'}
            </button>
            {error && (
              <p role="alert" style={{ color: 'var(--error, #b3261e)' }}>
                {error}
              </p>
            )}
          </>
        )}
      </div>
    </div>
  );
}
