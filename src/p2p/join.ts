/**
 * Opening a secure link on this device (#92, #107).
 */
import * as Y from 'yjs';
import {
  formatCapability, memberFromInvite, parseCapability, parseLink, roomIdOf, type Capability, type SecureLink,
} from './capability';
import { SecureSyncClient } from './SecureSyncClient';
import { useSecureLinkStore } from './linkStore';
import { useAppStore, type TexProject } from '../store/useAppStore';

export interface LinkProbe {
  name: string;
  files: string[];
}

/**
 * Connects once to read the project's name and file list, before anything
 * is created locally. That checks that the relay answers and that the room
 * holds a document readable with this key. An empty legacy room is
 * reported as an error. Without this, the recipient would get an empty
 * project and no explanation.
 *
 * For an invite (#107) this connection is also where the invite is taken:
 * the relay records that this device's member key holds it, and from then
 * on the invite works for nobody else.
 */
export function probeLink(
  link: { capability: Exclude<Capability, { kind: 'invite' }>; relayUrl: string }, timeoutMs = 10000,
): Promise<LinkProbe> {
  return new Promise((resolve, reject) => {
    const doc = new Y.Doc();
    let warning = '';
    const memberRoom = link.capability.kind === 'member';
    const client = new SecureSyncClient({
      relayUrl: link.relayUrl,
      capability: link.capability,
      doc,
      onWarning: (m) => { warning = m; },
      onDenied: (message) => {
        finish();
        reject(new Error(message));
      },
      onSynced: () => {
        const files = Array.from(doc.getMap('files').keys());
        const name = String(doc.getMap('meta').get('name') ?? '');
        finish();
        // The invite is already taken at this point, so turning the member
        // away now would waste it. An empty member room opens empty.
        if (files.length === 0 && !memberRoom) {
          reject(new Error(warning
            || 'The link works, but its room is empty. The sharer may have replaced this link with a new one, or the relay lost its data.'));
        } else {
          resolve({ name: name || 'Shared project', files });
        }
      },
    });
    const timer = setTimeout(() => {
      finish();
      reject(new Error(`Could not reach the relay at ${link.relayUrl}. It may be offline, or it may need an access token.`));
    }, timeoutMs);
    function finish() {
      clearTimeout(timer);
      client.destroy();
    }
    client.connect();
  });
}

/**
 * Finds the local project already joined to this link's room, if any. A
 * link opened twice should not make two copies. Neither should a view link
 * for a room this device can already edit, nor an invite to a room this
 * device is already in (which would only waste the invite).
 */
async function existingProjectFor(link: SecureLink): Promise<TexProject | null> {
  const room = await roomIdOf(link.capability);
  const { links } = useSecureLinkStore.getState();
  const { texProjects } = useAppStore.getState();
  for (const [projectId, record] of Object.entries(links)) {
    try {
      const cap = await parseCapability(record.capability);
      if (await roomIdOf(cap) !== room) continue;
      const project = texProjects.find(p => p.id === projectId);
      if (!project) continue;
      // An edit link upgrades a view-only copy that is already here.
      if (link.capability.kind === 'edit' && cap.kind === 'view') {
        useSecureLinkStore.getState().setLink(projectId, {
          ...record, capability: formatCapability(link.capability), relayUrl: link.relayUrl,
        });
      }
      return project;
    } catch {
      continue;
    }
  }
  return null;
}

export async function joinSecureLink(input: string): Promise<{ project: TexProject; probe: LinkProbe | null }> {
  const link = await parseLink(input);
  const existing = await existingProjectFor(link);
  if (existing) return { project: existing, probe: null };

  // An invite becomes this device's own member identity (#107). Its keys
  // are made here; only their public halves go to the relay.
  const capability = link.capability.kind === 'invite' ? await memberFromInvite(link.capability) : link.capability;
  const probe = await probeLink({ capability, relayUrl: link.relayUrl });
  const project = await useAppStore.getState().createTexProject(probe.name);
  useSecureLinkStore.getState().setLink(project.id, {
    capability: formatCapability(capability),
    relayUrl: link.relayUrl,
    createdAt: new Date().toISOString(),
    joined: true,
  });
  return { project, probe };
}
