import { config } from "./config.js";
import { db, getStateNumber, setState, tryLock, unlock } from "./db.js";
import { getMe, getMessage, listConversations, listMessageIds, type Me, type MessageDetail } from "./instagram.js";
import { log, parseMetaTime } from "./util.js";

// Re-check a little before the last poll so nothing slips through on clock skew.
const OVERLAP_MS = 10 * 60 * 1000;
// Meta only serves details for the newest 20 messages per conversation.
const META_MESSAGE_WINDOW = 20;

export interface PollResult {
  skipped?: boolean;
  conversations: number;
  newMessages: number;
  possibleGaps: number;
}

function isBusiness(me: Me, who?: { id: string; username?: string }): boolean {
  if (!who) return false;
  if (who.id === me.id || (me.user_id && who.id === me.user_id)) return true;
  return Boolean(me.username && who.username && who.username === me.username);
}

function customerOf(me: Me, msg: MessageDetail): { id: string; username?: string } | undefined {
  if (msg.from && !isBusiness(me, msg.from)) return msg.from;
  return msg.to?.data?.find((p) => !isBusiness(me, p));
}

const insertMessage = db.prepare(`
  INSERT OR IGNORE INTO messages
    (id, conversation_id, created_ms, from_id, from_name, from_business, text, fetched_ms)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`);

const upsertConversation = db.prepare(`
  INSERT INTO conversations (id, customer_id, customer_name, updated_ms)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    customer_id   = COALESCE(excluded.customer_id, conversations.customer_id),
    customer_name = COALESCE(excluded.customer_name, conversations.customer_name),
    updated_ms    = MAX(conversations.updated_ms, excluded.updated_ms)
`);

const markGap = db.prepare("UPDATE conversations SET gap_ms = ? WHERE id = ?");
const existingIds = db.prepare("SELECT id FROM messages WHERE conversation_id = ?");
const countForConversation = db.prepare("SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?");

export async function poll(): Promise<PollResult> {
  if (!tryLock("poll", 30 * 60 * 1000)) {
    log("Poll already running, skipping");
    return { skipped: true, conversations: 0, newMessages: 0, possibleGaps: 0 };
  }

  try {
    const startedAt = Date.now();
    const lastStart = getStateNumber("last_poll_started_ms");
    const since = lastStart
      ? lastStart - OVERLAP_MS
      : startedAt - config.initialLookbackHours * 3600 * 1000;

    const me = await getMe();
    if (me.username) setState("ig_username", me.username);

    const conversations = await listConversations(since, parseMetaTime);
    let newMessages = 0;
    let possibleGaps = 0;

    for (const conv of conversations) {
      const refs = await listMessageIds(conv.id);
      const known = new Set(
        (existingIds.all(conv.id) as { id: string }[]).map((r) => r.id),
      );
      const fresh = refs.filter((r) => !known.has(r.id));

      // Every message Meta can show us is new, and we had seen this chat before:
      // more than 20 messages arrived since the last poll, so some may be lost.
      const hadMessages = (countForConversation.get(conv.id) as { n: number }).n > 0;
      if (hadMessages && fresh.length >= META_MESSAGE_WINDOW && fresh.length === refs.length) {
        markGap.run(Date.now(), conv.id);
        possibleGaps++;
        log(`Possible gap in conversation ${conv.id}: more than ${META_MESSAGE_WINDOW} new messages since last poll`);
      }

      let customer: { id: string; username?: string } | undefined;
      let latest = parseMetaTime(conv.updated_time);

      for (const ref of fresh) {
        const msg = await getMessage(ref.id);
        if (!msg) continue;
        const created = parseMetaTime(msg.created_time);
        const fromBusiness = isBusiness(me, msg.from);
        insertMessage.run(
          msg.id,
          conv.id,
          Number.isFinite(created) ? created : Date.now(),
          msg.from?.id ?? null,
          msg.from?.username ?? null,
          fromBusiness ? 1 : 0,
          msg.message ?? null,
          Date.now(),
        );
        newMessages++;
        customer ??= customerOf(me, msg);
        if (Number.isFinite(created) && !(created <= latest)) latest = created;
      }

      upsertConversation.run(
        conv.id,
        customer?.id ?? null,
        customer?.username ?? null,
        Number.isFinite(latest) ? latest : Date.now(),
      );
    }

    setState("last_poll_started_ms", String(startedAt));
    setState("last_poll_ok_ms", String(Date.now()));
    log(`Poll done: ${conversations.length} active conversations, ${newMessages} new messages`);
    return { conversations: conversations.length, newMessages, possibleGaps };
  } finally {
    unlock("poll");
  }
}

/** Deletes stored messages older than RETENTION_DAYS. */
export function applyRetention(): number {
  const cutoff = Date.now() - config.retentionDays * 24 * 3600 * 1000;
  const result = db.prepare("DELETE FROM messages WHERE created_ms < ?").run(cutoff);
  db.prepare(
    "DELETE FROM conversations WHERE id NOT IN (SELECT DISTINCT conversation_id FROM messages)",
  ).run();
  return Number(result.changes);
}
