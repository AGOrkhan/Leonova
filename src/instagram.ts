import { config } from "./config.js";
import { getState, getStateNumber, setState } from "./db.js";
import { log, sleep } from "./util.js";

const HOST = "https://graph.instagram.com";
// Meta allows 2 calls/second per Instagram account on the Conversations API.
const MIN_GAP_MS = 600;

let lastCallMs = 0;

export class MetaError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: number,
    readonly subcode?: number,
  ) {
    super(message);
    this.name = "MetaError";
  }

  get isTokenProblem(): boolean {
    return this.code === 190 || this.status === 401;
  }
}

// ---------- token handling ----------

/**
 * The token in .env is only the seed. Refreshed tokens live in the DB.
 * If .env holds a different token than the one we seeded from, the user pasted
 * a new one, so we switch to it.
 */
export function currentToken(): string {
  const envToken = config.ig.token;
  const seed = getState("ig_token_seed");
  const stored = getState("ig_token");
  if (envToken && envToken !== seed) {
    setState("ig_token_seed", envToken);
    setState("ig_token", envToken);
    setState("ig_token_since_ms", String(Date.now()));
    return envToken;
  }
  return stored ?? envToken;
}

export async function refreshToken(): Promise<{ expiresInDays: number }> {
  const token = currentToken();
  const url = new URL(`${HOST}/refresh_access_token`);
  url.searchParams.set("grant_type", "ig_refresh_token");
  url.searchParams.set("access_token", token);
  const data = (await request(url)) as { access_token?: string; expires_in?: number };
  if (!data.access_token) throw new Error("Token refresh returned no access_token");
  setState("ig_token", data.access_token);
  setState("ig_token_since_ms", String(Date.now()));
  setState("ig_token_refreshed_ms", String(Date.now()));
  const expiresInDays = Math.round((data.expires_in ?? 0) / 86400);
  log(`Instagram token refreshed, valid for ~${expiresInDays} days`);
  return { expiresInDays };
}

/** Meta only refreshes tokens that are at least 24h old. We refresh weekly. */
export function tokenNeedsRefresh(now = Date.now()): boolean {
  const since = getStateNumber("ig_token_since_ms") ?? now;
  return now - since > 7 * 24 * 3600 * 1000;
}

// ---------- low-level request ----------

async function request(url: URL | string, attempt = 1): Promise<unknown> {
  const wait = lastCallMs + MIN_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastCallMs = Date.now();

  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  } catch (err) {
    if (attempt < 3) {
      await sleep(2000 * attempt);
      return request(url, attempt + 1);
    }
    throw err;
  }

  const body = (await res.json().catch(() => ({}))) as {
    error?: { message?: string; code?: number; error_subcode?: number };
  };

  if (!res.ok || body.error) {
    const e = body.error ?? {};
    const err = new MetaError(
      `Meta API ${res.status}: ${e.message ?? res.statusText} (code ${e.code ?? "?"})`,
      res.status,
      e.code,
      e.error_subcode,
    );
    // Rate limits (4, 17, 32, 613) and server errors are worth one more try.
    const transient = res.status >= 500 || [4, 17, 32, 613].includes(e.code ?? -1);
    if (transient && attempt < 3) {
      await sleep(5000 * attempt);
      return request(url, attempt + 1);
    }
    throw err;
  }
  return body;
}

function apiUrl(pathname: string, params: Record<string, string> = {}): URL {
  const url = new URL(`${HOST}/${config.ig.apiVersion}/${pathname}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set("access_token", currentToken());
  return url;
}

// ---------- API calls ----------

export interface Me {
  id: string;
  user_id?: string;
  username?: string;
}

export async function getMe(): Promise<Me> {
  return (await request(apiUrl("me", { fields: "id,user_id,username" }))) as Me;
}

export interface ConversationRef {
  id: string;
  updated_time: string | number;
}

interface Paged<T> {
  data?: T[];
  paging?: { next?: string };
}

/**
 * Conversations, newest first. Stops paging once it reaches conversations
 * last updated before `sinceMs`.
 */
export async function listConversations(
  sinceMs: number,
  parseTime: (v: unknown) => number,
): Promise<ConversationRef[]> {
  const out: ConversationRef[] = [];
  let next: string | URL | undefined = apiUrl("me/conversations", {
    platform: "instagram",
    fields: "id,updated_time",
  });

  for (let page = 0; next && page < 50; page++) {
    const body = (await request(next)) as Paged<ConversationRef>;
    let reachedOld = false;
    for (const conv of body.data ?? []) {
      const updated = parseTime(conv.updated_time);
      if (Number.isFinite(updated) && updated < sinceMs) {
        reachedOld = true;
        break;
      }
      out.push(conv);
    }
    if (reachedOld) break;
    next = body.paging?.next;
  }
  return out;
}

export interface MessageRef {
  id: string;
  created_time?: string;
}

/** Message IDs of a conversation (Meta only returns details for the newest 20). */
export async function listMessageIds(conversationId: string): Promise<MessageRef[]> {
  const body = (await request(apiUrl(conversationId, { fields: "messages" }))) as {
    messages?: Paged<MessageRef>;
  };
  return body.messages?.data ?? [];
}

export interface MessageDetail {
  id: string;
  created_time: string;
  from?: { id: string; username?: string };
  to?: { data?: { id: string; username?: string }[] };
  message?: string;
}

/** Returns null for messages Meta no longer serves (older than the newest 20, or deleted). */
export async function getMessage(messageId: string): Promise<MessageDetail | null> {
  try {
    return (await request(
      apiUrl(messageId, { fields: "id,created_time,from,to,message" }),
    )) as MessageDetail;
  } catch (err) {
    if (err instanceof MetaError && !err.isTokenProblem && err.status < 500) {
      log(`Skipping message ${messageId}: ${err.message}`);
      return null;
    }
    throw err;
  }
}
