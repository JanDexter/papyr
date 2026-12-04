/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_GOOGLE_CLIENT_ID: string;
  /** "1" for a self-hosted build: no sign-in gate (#92). */
  readonly VITE_SELF_HOSTED?: string;
  /** Default relay for secure links, or "same-origin". */
  readonly VITE_RELAY_URL?: string;
  /** Base URL for the links this install hands out. */
  readonly VITE_APP_URL?: string;
  /** Hosted Papyr service (accounts, share links, cloud AI). Empty: none (#101). */
  readonly VITE_SYNC_URL?: string;
  /** Google Workspace domain to restrict sign-in to (`hd`). Empty: any account. */
  readonly VITE_GOOGLE_HOSTED_DOMAIN?: string;
  /** Dev override for the hosted API origin. */
  readonly VITE_API_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
