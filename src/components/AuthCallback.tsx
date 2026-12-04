/**
 * Minimal page rendered inside the OAuth popup after Google redirects back.
 * The parent window polls popup.location.href via the interval mechanism
 * in web.ts — this component just shows a brief status message while that
 * handshake completes.
 */
export function AuthCallback() {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100vh', fontFamily: 'system-ui, sans-serif' }}>
      <p>Signing in… you can close this window.</p>
    </div>
  );
}
