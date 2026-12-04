/**
 * Client for the project, membership and share-link API.
 *
 * These endpoints replace the old `/workspaces` pair, where the workspace id
 * doubled as its own invite code and anyone holding it could mint a token.
 * Access is now membership in a database, so it can be granted per person,
 * scoped to a role, and revoked.
 */

import { HOSTED_SYNC_URL, NO_HOSTED_SERVICE } from '../lib/hostedService';

export type Role = 'owner' | 'editor' | 'commenter' | 'viewer';

const ROLE_RANK: Record<Role, number> = { viewer: 0, commenter: 1, editor: 2, owner: 3 };

export function roleAtLeast(role: Role, minimum: Role): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[minimum];
}

/** Whether this role may change the document. */
export function canWrite(role: Role): boolean {
  return roleAtLeast(role, 'editor');
}

export const ROLE_LABELS: Record<Role, string> = {
  owner: 'Owner',
  editor: 'Editor',
  commenter: 'Commenter',
  viewer: 'Viewer',
};

export const ROLE_DESCRIPTIONS: Record<Role, string> = {
  owner: 'Full access, including sharing and deletion',
  editor: 'Can edit the document',
  commenter: 'Can read and comment, but not edit',
  viewer: 'Can read only',
};

export interface Project {
  id: string;
  owner_id: string;
  name: string;
  created_at: string;
  updated_at: string;
  role: Role;
}

export interface Member {
  user_id: string;
  role: Role;
  email: string;
  name: string;
  picture: string;
  /** 1 when this is an invite the person has not yet claimed by signing in. */
  pending: 0 | 1;
}

export interface ShareLink {
  token: string;
  project_id: string;
  role: Role;
  require_signin: number;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
  url: string;
}

export interface RedeemResult {
  projectId: string;
  project: Project;
  role: Role;
  /** Present only for anonymous links: a token scoped to this one project. */
  token?: string;
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly requiresSignin = false) {
    super(message);
    this.name = 'ApiError';
  }
}

/** Default API origin. Overridable so a dev build can point at a local
 * Worker. Empty when the build has no hosted service (#101). */
export const DEFAULT_API_URL =
  (import.meta.env.VITE_API_URL as string | undefined)
  || HOSTED_SYNC_URL;

export function apiBaseUrl(): string {
  return (localStorage.getItem('papyr:apiUrl') || DEFAULT_API_URL).replace(/\/$/, '');
}

/** The session token minted at sign-in, or a scoped token from a share link. */
export function authToken(): string | null {
  return sessionStorage.getItem('papyr:papyrToken');
}

async function call<T>(
  path: string,
  init: RequestInit & { auth?: boolean } = {},
): Promise<T> {
  const { auth = true, headers, ...rest } = init;
  // No hosted service in this build: say so instead of fetching a relative
  // path from whatever served the page (#101).
  if (!apiBaseUrl()) throw new ApiError(NO_HOSTED_SERVICE, 0);
  const merged: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(headers as Record<string, string> | undefined),
  };
  if (auth) {
    const token = authToken();
    if (token) merged.Authorization = `Bearer ${token}`;
  }

  const res = await fetch(`${apiBaseUrl()}${path}`, { ...rest, headers: merged });
  const body = await res.json().catch(() => ({})) as { error?: string; requiresSignin?: boolean };

  if (!res.ok) {
    throw new ApiError(
      body.error || `Request failed (${res.status})`,
      res.status,
      Boolean(body.requiresSignin),
    );
  }
  return body as T;
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

export async function listProjects(): Promise<Project[]> {
  const { projects } = await call<{ projects: Project[] }>('/projects');
  return projects;
}

export async function createProject(name: string): Promise<Project> {
  const { project } = await call<{ project: Project }>('/projects', {
    method: 'POST',
    body: JSON.stringify({ name }),
  });
  return project;
}

export async function getProject(id: string): Promise<{ project: Project; members: Member[] }> {
  return call(`/projects/${encodeURIComponent(id)}`);
}

export async function renameProject(id: string, name: string): Promise<void> {
  await call(`/projects/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ name }),
  });
}

export async function deleteProject(id: string): Promise<void> {
  await call(`/projects/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

// ---------------------------------------------------------------------------
// Members
// ---------------------------------------------------------------------------

export async function listMembers(projectId: string): Promise<Member[]> {
  const { members } = await call<{ members: Member[] }>(
    `/projects/${encodeURIComponent(projectId)}/members`,
  );
  return members;
}

export async function addMember(
  projectId: string, email: string, role: Exclude<Role, 'owner'>,
): Promise<{ pending: boolean }> {
  return call(`/projects/${encodeURIComponent(projectId)}/members`, {
    method: 'POST',
    body: JSON.stringify({ email, role }),
  });
}

export async function updateMemberRole(
  projectId: string, userId: string, role: Exclude<Role, 'owner'>,
): Promise<void> {
  await call(`/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(userId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ role }),
  });
}

/** Removes a member by user id, or a pending invite by email address. */
export async function removeMember(projectId: string, userIdOrEmail: string): Promise<void> {
  await call(
    `/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(userIdOrEmail)}`,
    { method: 'DELETE' },
  );
}

// ---------------------------------------------------------------------------
// Share links
// ---------------------------------------------------------------------------

export async function listShareLinks(projectId: string): Promise<ShareLink[]> {
  const { links } = await call<{ links: ShareLink[] }>(
    `/projects/${encodeURIComponent(projectId)}/share-links`,
  );
  return links;
}

export async function createShareLink(
  projectId: string,
  opts: { role: Exclude<Role, 'owner'>; requireSignin: boolean; expiresAt?: string | null },
): Promise<ShareLink> {
  const { link } = await call<{ link: ShareLink }>(
    `/projects/${encodeURIComponent(projectId)}/share-links`,
    { method: 'POST', body: JSON.stringify(opts) },
  );
  return link;
}

export async function revokeShareLink(token: string): Promise<void> {
  await call(`/share-links/${encodeURIComponent(token)}`, { method: 'DELETE' });
}

/** Exchanges a share token for access. Works signed out for anonymous links. */
export async function redeemShareLink(token: string): Promise<RedeemResult> {
  return call<RedeemResult>(`/share/${encodeURIComponent(token)}/redeem`, { method: 'POST' });
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

export async function listProjectFiles(
  projectId: string,
): Promise<{ filename: string; updated_at: string }[]> {
  const { files } = await call<{ files: { filename: string; updated_at: string }[] }>(
    `/projects/${encodeURIComponent(projectId)}/files`,
  );
  return files;
}

export async function readProjectFile(projectId: string, filename: string): Promise<string> {
  const { content } = await call<{ content: string }>(
    `/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(filename)}`,
  );
  return content;
}

export async function writeProjectFile(
  projectId: string, filename: string, content: string,
): Promise<void> {
  await call(
    `/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(filename)}`,
    { method: 'PUT', body: JSON.stringify({ content }) },
  );
}
