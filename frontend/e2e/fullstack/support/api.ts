import { randomBytes, randomUUID } from 'node:crypto';

import { type APIRequestContext, type APIResponse, request } from '@playwright/test';

import { BASE_URL } from './env';
import { Mailbox } from './mail';
import type { Account } from './ui';

/**
 * Seeding through the public REST API of the test stack, so editor tests start
 * from a known map without driving every setup step through the UI. Everything
 * here goes through the edge like the browser does; nothing touches the
 * database directly.
 */

export interface NodeState {
  id: string;
  parent_id: string | null;
  position: string;
  text: string;
  style: Record<string, unknown>;
  version: number;
}

export interface LinkState {
  id: string;
  source_id: string;
  target_id: string;
  label: string | null;
  version: number;
}

export interface Snapshot {
  map_id: string;
  version: number;
  settings: Record<string, unknown>;
  nodes: NodeState[];
  links: LinkState[];
}

/** A signed-in API client for one account. */
export interface Session {
  readonly account: Account;
  readonly userId: string;
  readonly token: string;
  readonly api: APIRequestContext;
  /** Request identity for operations sent by this session. */
  readonly clientId: string;
  clientSeq: number;
}

async function ok(response: APIResponse, what: string): Promise<unknown> {
  if (!response.ok()) {
    throw new Error(`${what}: ${String(response.status())} ${await response.text()}`);
  }
  const text = await response.text();
  return text === '' ? null : (JSON.parse(text) as unknown);
}

function tokenOf(link: string): string {
  const token = link.split('#token=')[1];
  if (!token) {
    throw new Error(`No token in ${link}`);
  }
  return decodeURIComponent(token);
}

async function newApi(): Promise<APIRequestContext> {
  return request.newContext({ baseURL: BASE_URL, ignoreHTTPSErrors: true });
}

/** A UUIDv7 with the current time, as the operation contract requires for new rows. */
export function uuidv7(): string {
  const bytes = randomBytes(16);
  let ms = BigInt(Date.now());
  for (let index = 5; index >= 0; index -= 1) {
    bytes[index] = Number(ms & 0xffn);
    ms >>= 8n;
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Signs in through the API (the browser signs in separately through the UI). */
export async function login(account: Account): Promise<Session> {
  const api = await newApi();
  const body = (await ok(
    await api.post('/api/v1/auth/login/', {
      data: { email: account.email, password: account.password },
    }),
    'login',
  )) as { access: string; user: { id: string } };
  return {
    account,
    userId: body.user.id,
    token: body.access,
    api,
    clientId: randomUUID(),
    clientSeq: 0,
  };
}

/** Registers an account, confirms it from the real email and signs it in through the API. */
export async function registerVerified(mailbox: Mailbox, account: Account): Promise<Session> {
  const api = await newApi();
  await ok(
    await api.post('/api/v1/auth/register/', {
      data: { email: account.email, display_name: account.name, password: account.password },
    }),
    'register',
  );
  const text = await mailbox.waitFor(account.email, 'Confirm your Lattice email address');
  await ok(
    await api.post('/api/v1/auth/verify-email/', {
      data: { token: tokenOf(Mailbox.link(text, '/auth/verify-email')) },
    }),
    'verify email',
  );
  await api.dispose();
  return login(account);
}

function auth(session: Session): Record<string, string> {
  return { Authorization: `Bearer ${session.token}` };
}

export async function get<T>(session: Session, path: string): Promise<T> {
  return (await ok(await session.api.get(path, { headers: auth(session) }), `GET ${path}`)) as T;
}

export async function post<T>(session: Session, path: string, data: unknown): Promise<T> {
  return (await ok(
    await session.api.post(path, { headers: auth(session), data }),
    `POST ${path}`,
  )) as T;
}

export async function createWorkspace(session: Session, name: string): Promise<string> {
  const workspace = await post<{ slug: string }>(session, '/api/v1/workspaces/', { name });
  return workspace.slug;
}

/** Invites `member` to the workspace and accepts the emailed invitation as them. */
export async function addMember(
  owner: Session,
  slug: string,
  member: Session,
  mailbox: Mailbox,
  role: 'editor' | 'viewer' = 'editor',
): Promise<void> {
  await post(owner, `/api/v1/workspaces/${slug}/invitations/`, {
    email: member.account.email,
    role,
  });
  const text = await mailbox.waitFor(member.account.email, 'invited');
  await post(member, '/api/v1/invitations/accept/', {
    token: tokenOf(Mailbox.link(text, '/invitations/accept')),
  });
}

export interface SeededMap {
  id: string;
  rootId: string;
}

export async function createMap(session: Session, slug: string, title: string): Promise<SeededMap> {
  const map = await post<{ id: string }>(session, `/api/v1/workspaces/${slug}/maps/`, { title });
  const snapshot = await getSnapshot(session, map.id);
  const root = snapshot.nodes.find((node) => node.parent_id === null);
  if (!root) {
    throw new Error('A new map has no root node');
  }
  return { id: map.id, rootId: root.id };
}

export async function getSnapshot(session: Session, mapId: string): Promise<Snapshot> {
  return get<Snapshot>(session, `/api/v1/maps/${mapId}/snapshot/`);
}

/** Submits one operation through REST and returns the canonical operation. */
export async function submit(
  session: Session,
  mapId: string,
  kind: string,
  payload: Record<string, unknown>,
): Promise<{ seq: number; result: Record<string, unknown> }> {
  session.clientSeq += 1;
  return post(session, `/api/v1/maps/${mapId}/operations/`, {
    client_id: session.clientId,
    client_seq: session.clientSeq,
    kind,
    payload,
  });
}

/**
 * Submits one operation and, when the per-user operation bucket is empty (429 RATE_LIMITED),
 * waits for the `Retry-After` the server names and sends the same request again. The limiter
 * stays active; this only follows its protocol, for seeding large maps.
 */
export async function submitPaced(
  session: Session,
  mapId: string,
  kind: string,
  payload: Record<string, unknown>,
): Promise<void> {
  session.clientSeq += 1;
  const data = { client_id: session.clientId, client_seq: session.clientSeq, kind, payload };
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const response = await session.api.post(`/api/v1/maps/${mapId}/operations/`, {
      headers: auth(session),
      data,
    });
    if (response.status() !== 429) {
      await ok(response, `${kind} operation`);
      return;
    }
    const retryAfter = Number(response.headers()['retry-after'] ?? '1');
    await new Promise((resolve) => setTimeout(resolve, Math.max(0.05, retryAfter) * 1000));
  }
  throw new Error(`${kind} operation still rate limited after 50 attempts`);
}

export async function addNode(
  session: Session,
  mapId: string,
  parentId: string,
  text: string,
  afterId: string | null = null,
): Promise<string> {
  const nodeId = uuidv7();
  await submit(session, mapId, 'node.create', {
    node_id: nodeId,
    parent_id: parentId,
    after_id: afterId,
    text,
    style: {},
  });
  return nodeId;
}

/** A nested outline: each key is a node text, its value the children (or null for a leaf). */
export interface Outline {
  [text: string]: Outline | null;
}

/**
 * Creates the outline under `parentId` in document order and returns the id of every created
 * node by its text (texts must be unique within one seed).
 */
export async function seedOutline(
  session: Session,
  mapId: string,
  parentId: string,
  outline: Outline,
  ids: Record<string, string> = {},
): Promise<Record<string, string>> {
  let previous: string | null = null;
  for (const [text, children] of Object.entries(outline)) {
    const id = await addNode(session, mapId, parentId, text, previous);
    ids[text] = id;
    previous = id;
    if (children) {
      await seedOutline(session, mapId, id, children, ids);
    }
  }
  return ids;
}

export async function disposeAll(...sessions: Session[]): Promise<void> {
  for (const session of sessions) {
    await session.api.dispose();
  }
}
