import { useEffect, useRef, useState } from 'react';
import { useAppStore } from '../store/useAppStore';

export function UserAvatar() {
  const { googleUser, isSigningIn, signIn, signOut } = useAppStore();
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  // Close dropdown on outside click
  useEffect(() => {
    if (!dropdownOpen) return;
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [dropdownOpen]);

  if (!googleUser) {
    return (
      <button
        className="btn btn-ghost"
        style={{ fontSize: 12, padding: '4px 10px', whiteSpace: 'nowrap' }}
        onClick={() => signIn()}
        disabled={isSigningIn}
      >
        {isSigningIn ? 'Signing in…' : 'Sign in with Google'}
      </button>
    );
  }

  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <button
        className="icon-action"
        onClick={() => setDropdownOpen(!dropdownOpen)}
        title={googleUser.name}
        style={{ padding: 2 }}
      >
        <img
          src={googleUser.picture}
          alt={googleUser.name}
          style={{
            width: 28,
            height: 28,
            borderRadius: '50%',
            objectFit: 'cover',
          }}
          referrerPolicy="no-referrer"
        />
      </button>

      {dropdownOpen && (
        <div
          style={{
            position: 'absolute',
            top: '100%',
            right: 0,
            marginTop: 6,
            background: 'var(--surface-container)',
            border: '1px solid var(--outline-variant, rgba(255,255,255,0.1))',
            borderRadius: 8,
            padding: '12px 16px',
            minWidth: 200,
            zIndex: 1000,
            boxShadow: '0 4px 16px rgba(0,0,0,0.3)',
          }}
        >
          <div style={{ fontSize: 12, color: 'var(--secondary)', marginBottom: 4 }}>
            Signed in as
          </div>
          <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--on-surface)', marginBottom: 12, wordBreak: 'break-all' }}>
            {googleUser.email}
          </div>
          <button
            className="btn btn-ghost"
            style={{ width: '100%', fontSize: 12 }}
            onClick={() => { signOut(); setDropdownOpen(false); }}
          >
            Sign out
          </button>
        </div>
      )}
    </div>
  );
}
