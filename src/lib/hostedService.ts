/**
 * The optional hosted Papyr service: accounts, server projects, share links
 * (`/d/<token>`, `/p/<id>`), workspace sync and cloud AI (#101).
 *
 * Its address used to be a hard-coded workers.dev URL. That Worker has been
 * shut down, and a self-hosted image must neither contact it nor carry the
 * owner's infrastructure in its bundle. A build that wants a hosted service
 * sets VITE_SYNC_URL. Empty, the default, means there is none, and the
 * features that need it say so rather than calling out to nowhere.
 */
export const HOSTED_SYNC_URL: string =
  ((import.meta.env.VITE_SYNC_URL as string | undefined) ?? '').trim().replace(/\/+$/, '');

export const hasHostedService: boolean = HOSTED_SYNC_URL !== '';

export const NO_HOSTED_SERVICE =
  'This build of Papyr is not connected to a hosted Papyr service, so accounts, '
  + 'server projects, share links and cloud AI are not available. '
  + 'Secure links and everything stored on this device still work.';
