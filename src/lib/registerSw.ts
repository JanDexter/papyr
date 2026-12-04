/**
 * Registers the same-origin offline Service Worker in production web builds (#3).
 *
 * Skips desktop (Tauri) builds, dev server runs, and non-secure non-localhost
 * origins where browsers disallow service workers.
 */
import { isTauri } from '../api';

export function registerOfflineServiceWorker(): void {
  if (isTauri) return;
  if (!import.meta.env.PROD) return;
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;

  const isLocalhost = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
  if (window.location.protocol !== 'https:' && !isLocalhost) return;

  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {
      // Offline caching is progressive enhancement; never break app startup.
    });
  });
}
