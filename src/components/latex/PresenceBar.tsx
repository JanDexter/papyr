import { useEffect, useState } from 'react';
import type { Awareness } from 'y-protocols/awareness';
import { sanitizePeerUser } from '../../p2p/peerIdentity';

export interface Peer {
  clientId: number;
  name: string;
  color: string;
}

export interface PresenceBarProps {
  /** The awareness instance for the open document, or null when not in a
   * collaborative session. */
  awareness: Awareness | null;
  /** Excluded from the stack — you already know you're here. */
  localClientId?: number;
  max?: number;
}

/**
 * Avatar stack of everyone currently in the document.
 *
 * Awareness has been populated with a name and colour since collaboration
 * was added; nothing surfaced it. The colours match the remote cursors in
 * the editor, so a face in this bar and a caret in the text are visibly the
 * same person.
 */
export function PresenceBar({ awareness, localClientId, max = 5 }: PresenceBarProps) {
  const [peers, setPeers] = useState<Peer[]>([]);

  useEffect(() => {
    if (!awareness) {
      setPeers([]);
      return;
    }

    const read = () => {
      const next: Peer[] = [];
      awareness.getStates().forEach((state, clientId) => {
        if (clientId === (localClientId ?? awareness.clientID)) return;
        const raw = (state as { user?: unknown }).user;
        if (!raw) return;
        // A peer's state is whatever they sent, unsigned: a number for a name
        // used to throw in render and unmount the app (#101).
        const user = sanitizePeerUser(raw, clientId);
        next.push({ clientId, name: user.name, color: user.color });
      });
      next.sort((a, b) => a.clientId - b.clientId);
      setPeers(next);
    };

    read();
    awareness.on('change', read);
    return () => awareness.off('change', read);
  }, [awareness, localClientId]);

  if (peers.length === 0) return null;

  const shown = peers.slice(0, max);
  const overflow = peers.length - shown.length;

  return (
    <div className="presence-bar" aria-label={`${peers.length} other people editing`}>
      {shown.map(p => (
        <span
          key={p.clientId}
          className="presence-avatar"
          style={{ background: p.color }}
          title={p.name}
        >
          {p.name.trim().slice(0, 1).toUpperCase() || '?'}
        </span>
      ))}
      {overflow > 0 && (
        <span className="presence-avatar presence-overflow" title={`${overflow} more`}>
          +{overflow}
        </span>
      )}
    </div>
  );
}
