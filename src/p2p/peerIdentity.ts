/**
 * What a remote peer says about itself, made safe to render (#101).
 *
 * Awareness frames on a secure link are encrypted but not signed: anyone
 * holding the link, a view link included, decides what their `user` field
 * contains. Two consumers trusted it:
 *
 *  - PresenceBar called `.trim()` on the name, so `{"name":1}` threw during
 *    render and took the app down.
 *  - y-codemirror.next writes `user.color` and `user.colorLight` into a
 *    `style="background-color: …"` attribute, so a "colour" such as
 *    `red;position:fixed;inset:0;z-index:99999` could lay a fake page over
 *    the editor.
 *
 * So every remote `user` is rewritten to a capped string name and strict
 * hex colours before anything reads it. node_modules stays untouched.
 */
import type { Awareness } from 'y-protocols/awareness';

export const MAX_PEER_NAME = 40;
const HEX_COLOR = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;

/** A fixed palette, so a peer with no usable colour still gets a stable one. */
const PALETTE = ['#30bced', '#6eeb83', '#ffbc42', '#ee6352', '#9ac2c9', '#8acb88', '#1be7ff', '#c879ff'];

export interface PeerUser {
  name: string;
  color: string;
  colorLight: string;
}

export function isSafeColor(value: unknown): value is string {
  return typeof value === 'string' && HEX_COLOR.test(value);
}

export function safePeerName(value: unknown): string {
  if (typeof value !== 'string') return 'Anonymous';
  // Control characters have no place in a display name and can garble the
  // caret label.
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_PEER_NAME).trim();
  return cleaned || 'Anonymous';
}

export function colorForClient(clientId: number): string {
  const i = Math.abs(Math.trunc(Number.isFinite(clientId) ? clientId : 0)) % PALETTE.length;
  return PALETTE[i];
}

export function sanitizePeerUser(user: unknown, clientId: number): PeerUser {
  const u = (user && typeof user === 'object' ? user : {}) as Record<string, unknown>;
  const color = isSafeColor(u.color) ? u.color : colorForClient(clientId);
  const colorLight = isSafeColor(u.colorLight) ? u.colorLight : `${color.slice(0, 7)}33`;
  return { name: safePeerName(u.name), color, colorLight };
}

/**
 * Rewrites every remote peer's `user` in place as soon as its state
 * arrives. Install it before the editor binding: awareness listeners run in
 * the order they were added, so y-codemirror's own `change` listener then
 * only ever sees the sanitised state. Returns a function that removes it.
 */
export function guardRemoteAwareness(awareness: Awareness): () => void {
  const onChange = ({ added, updated }: { added: number[]; updated: number[] }) => {
    const states = awareness.getStates();
    for (const id of [...added, ...updated]) {
      if (id === awareness.clientID) continue;
      const state = states.get(id) as Record<string, unknown> | undefined;
      if (!state || typeof state !== 'object') continue;
      if ('user' in state) state.user = sanitizePeerUser(state.user, id);
    }
  };
  awareness.on('change', onChange);
  awareness.on('update', onChange);
  return () => {
    awareness.off('change', onChange);
    awareness.off('update', onChange);
  };
}
