/**
 * Room naming, mirroring cloudflare/src/rooms.ts.
 *
 * Room ids used to start with the workspace id, and the Worker authorised a
 * connection by checking that prefix — which made the token itself the
 * permission. The id now names only which document the room is for; whether
 * you may join it is a membership lookup on the server.
 */

const TEX_PREFIX = 'proj';

export function texRoomId(projectId: string, filename: string): string {
  return `${TEX_PREFIX}::${encodeURIComponent(projectId)}::tex::${encodeURIComponent(filename)}`;
}

export function projectRoomId(projectId: string): string {
  return `${TEX_PREFIX}::${encodeURIComponent(projectId)}::workspace`;
}

/** The room holding one user's own library (documents, notes, citations).
 * Private to that user — the Worker checks the id against the caller's own. */
export function userLibraryRoomId(userId: string): string {
  return `user::${encodeURIComponent(userId)}::library`;
}
