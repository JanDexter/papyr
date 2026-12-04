/**
 * Which local LaTeX projects are shared through secure links, and with
 * which key (#92).
 *
 * Kept apart from the main store: it is small, it has its own persistence
 * key, and nothing outside sharing needs it.
 *
 * The capability string is a secret. Anyone who can read this browser
 * profile's storage can read it, but they can read the documents
 * themselves just as well. It never leaves the device except inside a
 * link the user copies.
 */
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { defaultRelayUrl } from './config';

export interface SecureLinkRecord {
  /** Legacy links (#92): `e1.…` for a project this device can edit, `v1.…`
   * for view-only. Member access (#107): `o2.…` for the owner, `m2.…` for a
   * member, whose role is in the owner's signed list rather than in the key. */
  capability: string;
  relayUrl: string;
  createdAt: string;
  /** Opened from someone else's link, rather than shared from here. A
   * joined project never pushes its local files into the room: its local
   * files are only a mirror of the room. */
  joined?: boolean;
}

interface SecureLinkState {
  relayUrl: string;
  setRelayUrl: (url: string) => void;
  links: Record<string, SecureLinkRecord>;
  setLink: (projectId: string, record: SecureLinkRecord) => void;
  removeLink: (projectId: string) => void;
}

export const useSecureLinkStore = create<SecureLinkState>()(persist(
  (set) => ({
    relayUrl: defaultRelayUrl(),
    setRelayUrl: (relayUrl) => set({ relayUrl: relayUrl.trim() }),
    links: {},
    setLink: (projectId, record) => set(s => ({ links: { ...s.links, [projectId]: record } })),
    removeLink: (projectId) => set(s => {
      const links = { ...s.links };
      delete links[projectId];
      return { links };
    }),
  }),
  {
    name: 'papyr-secure-links',
    version: 1,
    // An empty saved relay URL should not mask one the build provides.
    merge: (persisted, current) => {
      const p = (persisted ?? {}) as Partial<SecureLinkState>;
      return { ...current, ...p, relayUrl: p.relayUrl || current.relayUrl };
    },
  },
));

export function capabilityKind(record: SecureLinkRecord | undefined): 'edit' | 'view' | 'owner' | 'member' | null {
  if (!record) return null;
  const c = record.capability;
  if (c.startsWith('e1.')) return 'edit';
  if (c.startsWith('o2.')) return 'owner';
  if (c.startsWith('m2.')) return 'member';
  return 'view';
}
