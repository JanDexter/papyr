/**
 * Build-time settings for Open Core vs. hosted/enterprise editions (#92).
 *
 * Open Core (local-first, no account/sign-in gate) is the default build mode.
 * Set `VITE_SELF_HOSTED=0` or `VITE_EDITION=hosted` to opt in to hosted
 * account features.
 *
 *   VITE_SELF_HOSTED=0          enable the Google sign-in gate and hosted
 *                               account features (cloud AI, server projects).
 *   VITE_EDITION=hosted         same as VITE_SELF_HOSTED=0.
 *   VITE_RELAY_URL=<url>        default relay for secure links. The value
 *                               `same-origin` means the server that served the
 *                               page, which is how the Docker image runs.
 *   VITE_APP_URL=<url>          base for the links this install hands out,
 *                               when it differs from where the page is served.
 */
import { isTauri } from '../api';

export const selfHosted: boolean =
  import.meta.env.VITE_SELF_HOSTED !== '0' && import.meta.env.VITE_EDITION !== 'hosted';

export function defaultRelayUrl(): string {
  const configured = (import.meta.env.VITE_RELAY_URL as string | undefined) ?? '';
  if (configured === 'same-origin') {
    if (typeof window === 'undefined' || isTauri) return '';
    return window.location.origin.replace(/^http/, 'ws');
  }
  return configured;
}

/**
 * Where a recipient's browser should open a link. In a browser that is this
 * app. The desktop app has no web address, so its links point at the
 * relay, which serves the web app when it is run from the Docker image.
 * Whatever the base, the recipient can paste the link into "Join with a
 * link" in any Papyr instead.
 */
export function appBaseUrl(relayUrl: string): string {
  const configured = import.meta.env.VITE_APP_URL as string | undefined;
  if (configured) return configured;
  if (!isTauri && typeof window !== 'undefined') return window.location.origin;
  try {
    const u = new URL(relayUrl.replace(/^ws/i, 'http'));
    return u.origin;
  } catch {
    return 'https://localhost';
  }
}
