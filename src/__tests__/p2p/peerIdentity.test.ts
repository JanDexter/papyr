import { describe, it, expect } from 'vitest';
import * as Y from 'yjs';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import { guardRemoteAwareness, sanitizePeerUser } from '../../p2p/peerIdentity';

/**
 * y-codemirror.next interpolates a remote peer's `user.color` and
 * `user.colorLight` straight into a style attribute. A link holder could set
 * the colour to `red;position:fixed;inset:0;z-index:99999` and lay a fake
 * page over the editor (#101).
 */

const HEX = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;

function remoteUpdate(user: unknown): { update: Uint8Array; clientId: number } {
  const remote = new Awareness(new Y.Doc());
  remote.setLocalStateField('user', user);
  const update = encodeAwarenessUpdate(remote, [remote.clientID]);
  const clientId = remote.clientID;
  remote.destroy();
  return { update, clientId };
}

describe('sanitizePeerUser (#101)', () => {
  it('keeps a well-formed user', () => {
    expect(sanitizePeerUser({ name: 'Ana', color: '#30bced', colorLight: '#30bced33' }, 1))
      .toEqual({ name: 'Ana', color: '#30bced', colorLight: '#30bced33' });
  });

  it('replaces CSS in the colours and a non-string name', () => {
    const u = sanitizePeerUser({ name: { x: 1 }, color: 'red;position:fixed', colorLight: 'url(x)' }, 42);
    expect(u.name).toBe('Anonymous');
    expect(u.color).toMatch(HEX);
    expect(u.colorLight).toMatch(HEX);
  });

  it('caps the name at 40 characters', () => {
    expect(sanitizePeerUser({ name: 'y'.repeat(500) }, 1).name).toHaveLength(40);
  });
});

describe('guardRemoteAwareness (#101)', () => {
  it('a remote state with a malicious colour ends up with a safe hex colour', () => {
    const local = new Awareness(new Y.Doc());
    guardRemoteAwareness(local);
    const { update, clientId } = remoteUpdate({
      name: 1,
      color: 'red;position:fixed;inset:0;z-index:99999',
      colorLight: 'red;position:fixed',
    });
    applyAwarenessUpdate(local, update, 'remote');
    const user = local.getStates().get(clientId)?.user as Record<string, unknown>;
    expect(user.color).toMatch(HEX);
    expect(user.colorLight).toMatch(HEX);
    expect(user.name).toBe('Anonymous');
  });

  it('sanitises before a later change listener (the editor binding) reads the state', () => {
    const local = new Awareness(new Y.Doc());
    guardRemoteAwareness(local);
    let seen: unknown;
    local.on('change', () => {
      for (const [id, state] of local.getStates()) if (id !== local.clientID) seen = state.user;
    });
    const { update } = remoteUpdate({ name: 'Eve', color: 'red;inset:0' });
    applyAwarenessUpdate(local, update, 'remote');
    expect((seen as { color: string }).color).toMatch(HEX);
  });

  it('leaves the local state alone', () => {
    const local = new Awareness(new Y.Doc());
    guardRemoteAwareness(local);
    local.setLocalStateField('user', { name: 'Me', color: '#123456' });
    expect(local.getLocalState()?.user).toEqual({ name: 'Me', color: '#123456' });
  });
});
