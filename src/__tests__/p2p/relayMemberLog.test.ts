// @vitest-environment node
/**
 * An unreadable member list is reported through the relay's JSON logger,
 * which names a room only by its short tag (#112), never by its full id
 * (#107 had it on console.warn with the room id).
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { roomTag } from '../../../relay/log.mjs';

// members.mjs ships without a declaration file; only this one export is used.
type LoadMembership = (
  file: string, roomId: string, log?: { warn: (msg: string, fields: Record<string, unknown>) => void },
) => Promise<{ list: unknown }>;

let dir: string | null = null;
afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); dir = null; });

describe('loadMembership', () => {
  it('logs an unreadable member list by room tag, not to the console', async () => {
    const { loadMembership } = (await import('../../../relay/members.mjs' as string)) as { loadMembership: LoadMembership };
    dir = await mkdtemp(path.join(tmpdir(), 'papyr-members-log-'));
    const file = path.join(dir, 'room.members');
    await writeFile(file, '{not json');
    const roomId = 'a'.repeat(43);
    const lines: Array<[string, Record<string, unknown>]> = [];
    const warn = console.warn;
    const consoleLines: unknown[] = [];
    console.warn = (...args: unknown[]) => { consoleLines.push(args); };
    try {
      const m = await loadMembership(file, roomId, { warn: (msg, fields) => lines.push([msg, fields]) });
      expect(m.list).toBeNull();
    } finally {
      console.warn = warn;
    }
    expect(consoleLines).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0][1]).toEqual({ event: 'member_list_unreadable', room: roomTag(roomId) });
    expect(JSON.stringify(lines)).not.toContain(roomId);
  });
});
