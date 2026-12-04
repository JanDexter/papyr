import { describe, it, expect } from 'vitest';
import { texRoomId, projectRoomId, userLibraryRoomId } from '../../collab/workspaceApi';

/**
 * The client builds room ids and the Worker parses them to decide access, so
 * the two must agree exactly. These mirror cloudflare/src/rooms.ts.
 */

/** Reimplementation of the Worker's parser, kept in step with rooms.ts. */
function parseRoom(roomId: string): { kind: string; id: string } | null {
  const parts = roomId.split('::');
  if (parts.length < 2) return null;
  let id: string;
  try {
    id = decodeURIComponent(parts[1]);
  } catch {
    return null;
  }
  if (!id) return null;
  if (parts[0] === 'proj') return { kind: 'project', id };
  if (parts[0] === 'user') return { kind: 'user', id };
  return null;
}

describe('room ids', () => {
  it('round-trips a project id the server can authorise against', () => {
    const projectId = '3f2a1b7c-0d4e-4f5a-8b9c-1d2e3f4a5b6c';
    expect(parseRoom(texRoomId(projectId, 'main.tex'))).toEqual({
      kind: 'project', id: projectId,
    });
    expect(parseRoom(projectRoomId(projectId))).toEqual({ kind: 'project', id: projectId });
  });

  it('round-trips a user id for a private library room', () => {
    expect(parseRoom(userLibraryRoomId('11223344'))).toEqual({ kind: 'user', id: '11223344' });
  });

  it('gives each file in a project its own room', () => {
    const p = 'abc';
    expect(texRoomId(p, 'main.tex')).not.toBe(texRoomId(p, 'chapter2.tex'));
  });

  it('keeps a filename containing the separator from forging another room', () => {
    // Without encoding, a file called "x::tex::y" could name a different
    // project's room. The project segment must stay the second field.
    const room = texRoomId('proj-1', 'evil::proj::proj-2::tex::main.tex');
    expect(parseRoom(room)).toEqual({ kind: 'project', id: 'proj-1' });
  });

  it('keeps a project id containing the separator unambiguous', () => {
    const room = texRoomId('a::b', 'main.tex');
    expect(parseRoom(room)).toEqual({ kind: 'project', id: 'a::b' });
  });

  it('rejects ids that are not ours', () => {
    // The old scheme was "<workspaceId>::tex::…" with no prefix — those must
    // no longer resolve, or a stale client could reach an unauthorised room.
    expect(parseRoom('some-workspace-uuid::tex::p::main.tex')).toBeNull();
    expect(parseRoom('workspace')).toBeNull();
    expect(parseRoom('proj::')).toBeNull();
    expect(parseRoom('')).toBeNull();
  });
});
