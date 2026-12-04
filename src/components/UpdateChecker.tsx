import { useEffect, useRef, useState } from 'react';
import type { Update } from '@tauri-apps/plugin-updater';
import { isTauri } from '../api';

// The updater endpoint is a GitHub release asset (tauri.conf.json). While the
// repository is private, GitHub answers that URL with 404 for every
// unauthenticated client, so on every installed copy the check is expected to
// fail until releases are public (#111). A failed check is therefore logged
// once at info level and never shown: the banner only appears when a signed
// update was actually found, so the UI never claims an update that is not
// there and never nags about one it cannot reach.
const CHECK_TIMEOUT_MS = 15_000;

type Phase = 'available' | 'installing' | 'installed' | 'failed';

function message(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  return text || 'unknown error';
}

export function UpdateChecker() {
  const [phase, setPhase] = useState<Phase | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The Update from the launch check is kept and installed as-is. Checking a
  // second time on click could come back empty or fail and leave the banner
  // stuck on "Installing" with nothing happening (#111).
  const updateRef = useRef<Update | null>(null);

  useEffect(() => {
    if (!isTauri) return;
    let cancelled = false;

    (async () => {
      try {
        const { check } = await import('@tauri-apps/plugin-updater');
        const update = await check({ timeout: CHECK_TIMEOUT_MS });
        if (cancelled || !update?.available) return;
        updateRef.current = update;
        setPhase('available');
      } catch (e) {
        if (!cancelled) console.info('[UpdateChecker] no update information available:', message(e));
      }
    })();

    return () => { cancelled = true; };
  }, []);

  async function handleInstall() {
    const update = updateRef.current;
    if (!update) return;
    setPhase('installing');
    setError(null);
    try {
      await update.downloadAndInstall();
      // On Windows the NSIS installer closes Papyr itself. On macOS and Linux
      // the new version is in place but this process is still the old one,
      // and nothing here restarts it, so say so rather than imply the running
      // app is already updated (#111).
      setPhase('installed');
    } catch (e) {
      setError(message(e));
      setPhase('failed');
    }
  }

  if (!phase || !updateRef.current) return null;
  const version = updateRef.current.version;

  return (
    <div
      className="update-banner"
      role="status"
      aria-live="polite"
      data-testid="update-banner"
      style={{
        position: 'fixed',
        bottom: 32,
        right: 24,
        zIndex: 9999,
        background: 'var(--primary, #4f87c0)',
        color: '#fff',
        padding: '10px 18px',
        borderRadius: 8,
        boxShadow: '0 4px 16px rgba(0,0,0,0.25)',
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        fontSize: 13,
      }}
    >
      {phase === 'failed' ? (
        <span style={{ color: '#ffc4c4' }}>Update to v{version} failed: {error}</span>
      ) : phase === 'installing' ? (
        <span>Downloading and installing v{version}…</span>
      ) : phase === 'installed' ? (
        <span>v{version} is installed. Restart Papyr to use it.</span>
      ) : (
        <>
          <span>Update available: v{version}.</span>
          <button
            onClick={handleInstall}
            style={{
              background: 'rgba(255,255,255,0.2)',
              border: '1px solid rgba(255,255,255,0.4)',
              color: '#fff',
              borderRadius: 4,
              padding: '4px 10px',
              cursor: 'pointer',
              fontSize: 12,
            }}
          >
            Install
          </button>
        </>
      )}
      {phase !== 'installing' && (
        <button
          onClick={() => { updateRef.current = null; setPhase(null); }}
          aria-label="Dismiss"
          style={{
            background: 'none',
            border: 'none',
            color: 'rgba(255,255,255,0.7)',
            cursor: 'pointer',
            fontSize: 16,
            lineHeight: 1,
            padding: '0 4px',
          }}
        >
          ×
        </button>
      )}
    </div>
  );
}
