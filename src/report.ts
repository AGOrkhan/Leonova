import { writeFileSync } from "node:fs";
import { summarizeChat, summarizeDay, type ChatSummary, type DayOverview, type Outcome } from "./ai.js";
import { config } from "./config.js";
import { db, getState, getStateNumber, setState } from "./db.js";
import { sendEmail } from "./email.js";
import { applyRetention, poll } from "./poll.js";
import { errorMessage, escapeHtml, formatLocal, log, logError, zonedParts } from "./util.js";

const MAX_TRANSCRIPT_MESSAGES = 150;

interface StoredMessage {
  id: string;
  created_ms: number;
  from_business: number;
  from_name: string | null;
  text: string | null;
}

interface ChatReport {
  conversationId: string;
  customer: string;
  messages: StoredMessage[]; // within window
  earlier: StoredMessage[]; // context before window
  facts: Facts;
  summary: ChatSummary | null;
  summaryError?: string;
  possibleGap: boolean;
}

interface Facts {
  customerMessages: number;
  agencyMessages: number;
  firstReplyMinutes: number | null;
  longestWaitMinutes: number | null;
  waitingOnAgencyMinutes: number | null;
}

const OUTCOME_LABEL: Record<Outcome, string> = {
  booked: "Booked",
  likely_to_book: "Likely to book",
  in_progress: "In progress",
  waiting_on_customer: "Waiting on customer",
  waiting_on_agency: "Waiting on agency",
  lost: "Lost",
  info_only: "Info only",
  spam_or_irrelevant: "Spam / irrelevant",
  unclear: "Unclear",
};

const OUTCOME_COLOR: Record<Outcome, string> = {
  booked: "#1a7f37",
  likely_to_book: "#2da44e",
  in_progress: "#0969da",
  waiting_on_customer: "#6e7781",
  waiting_on_agency: "#bf3989",
  lost: "#cf222e",
  info_only: "#6e7781",
  spam_or_irrelevant: "#8c959f",
  unclear: "#9a6700",
};

// ---------- facts computed in code, not by the AI ----------

function computeFacts(messages: StoredMessage[], windowEnd: number): Facts {
  let customerMessages = 0;
  let agencyMessages = 0;
  let firstReplyMinutes: number | null = null;
  let longestWait = 0;
  let pendingSince: number | null = null;

  for (const m of messages) {
    if (m.from_business) {
      agencyMessages++;
      if (pendingSince !== null) {
        const wait = (m.created_ms - pendingSince) / 60000;
        firstReplyMinutes ??= wait;
        longestWait = Math.max(longestWait, wait);
        pendingSince = null;
      }
    } else {
      customerMessages++;
      pendingSince ??= m.created_ms;
    }
  }

  const waitingOnAgencyMinutes = pendingSince === null ? null : (windowEnd - pendingSince) / 60000;
  if (waitingOnAgencyMinutes !== null) longestWait = Math.max(longestWait, waitingOnAgencyMinutes);

  return {
    customerMessages,
    agencyMessages,
    firstReplyMinutes,
    longestWaitMinutes: customerMessages > 0 ? longestWait : null,
    waitingOnAgencyMinutes,
  };
}

function fmtMinutes(min: number | null): string {
  if (min === null) return "n/a";
  if (min < 60) return `${Math.round(min)} min`;
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  return m ? `${h} h ${m} min` : `${h} h`;
}

function factsText(f: Facts): string {
  const lines = [
    `Customer messages today: ${f.customerMessages}`,
    `Agency messages today: ${f.agencyMessages}`,
    `First agency reply after: ${fmtMinutes(f.firstReplyMinutes)}`,
    `Longest customer wait: ${fmtMinutes(f.longestWaitMinutes)}`,
  ];
  if (f.waitingOnAgencyMinutes !== null) {
    lines.push(`Customer's last message is still unanswered (waiting ${fmtMinutes(f.waitingOnAgencyMinutes)})`);
  }
  return lines.join("\n");
}

function speaker(m: StoredMessage, customer: string): string {
  return m.from_business ? "AGENCY" : `CUSTOMER (${customer})`;
}

function messageText(m: StoredMessage): string {
  return m.text?.trim() || "[non-text message: photo, video, voice note, share or reaction]";
}

function transcriptForAi(chat: Omit<ChatReport, "summary" | "facts">): string {
  const lines: string[] = [];
  for (const m of chat.earlier) {
    lines.push(`(earlier) [${formatLocal(m.created_ms, config.timezone)}] ${speaker(m, chat.customer)}: ${messageText(m)}`);
  }
  for (const m of chat.messages) {
    lines.push(`[${formatLocal(m.created_ms, config.timezone)}] ${speaker(m, chat.customer)}: ${messageText(m)}`);
  }
  return lines.join("\n");
}

// ---------- building ----------

async function buildChats(windowStart: number, windowEnd: number): Promise<ChatReport[]> {
  const convs = db
    .prepare(
      `SELECT c.id, c.customer_name, c.customer_id, c.gap_ms
         FROM conversations c
        WHERE EXISTS (SELECT 1 FROM messages m
                       WHERE m.conversation_id = c.id AND m.created_ms >= ? AND m.created_ms < ?)`,
    )
    .all(windowStart, windowEnd) as {
    id: string;
    customer_name: string | null;
    customer_id: string | null;
    gap_ms: number | null;
  }[];

  const selectMessages = db.prepare(
    `SELECT id, created_ms, from_business, from_name, text FROM messages
      WHERE conversation_id = ? AND created_ms < ?
      ORDER BY created_ms DESC LIMIT ?`,
  );

  const chats: ChatReport[] = [];
  for (const conv of convs) {
    const all = (selectMessages.all(conv.id, windowEnd, MAX_TRANSCRIPT_MESSAGES) as unknown as StoredMessage[]).reverse();
    const messages = all.filter((m) => m.created_ms >= windowStart);
    const earlier = all.filter((m) => m.created_ms < windowStart).slice(-10);
    const customer = conv.customer_name ? `@${conv.customer_name}` : `user ${conv.customer_id ?? conv.id.slice(0, 8)}`;
    const facts = computeFacts(messages, windowEnd);
    const base = {
      conversationId: conv.id,
      customer,
      messages,
      earlier,
      possibleGap: conv.gap_ms !== null && conv.gap_ms >= windowStart,
    };

    let summary: ChatSummary | null = null;
    let summaryError: string | undefined;
    try {
      summary = await summarizeChat(transcriptForAi(base), factsText(facts));
    } catch (err) {
      summaryError = errorMessage(err).split("\n")[0];
      logError(`AI summary failed for ${customer}:`, summaryError);
    }
    chats.push({ ...base, facts, summary, summaryError });
  }

  const priorityRank = { high: 0, normal: 1, low: 2 } as const;
  chats.sort((a, b) => {
    const pa = a.summary ? priorityRank[a.summary.priority] : 1;
    const pb = b.summary ? priorityRank[b.summary.priority] : 1;
    if (pa !== pb) return pa - pb;
    return (b.facts.waitingOnAgencyMinutes ?? -1) - (a.facts.waitingOnAgencyMinutes ?? -1);
  });
  return chats;
}

function digestForOverview(chats: ChatReport[]): string {
  return chats
    .map((c) => {
      const s = c.summary;
      if (!s) return `${c.customer}: (no AI summary) ${c.facts.customerMessages} customer messages, ${c.facts.agencyMessages} agency messages.`;
      return [
        `${c.customer} [${OUTCOME_LABEL[s.outcome]}, priority ${s.priority}]`,
        `Need: ${s.customer_need}`,
        `What happened: ${s.what_happened}`,
        `Why: ${s.outcome_reason}`,
        s.unanswered_questions.length ? `Unanswered: ${s.unanswered_questions.join("; ")}` : "",
        `Next step: ${s.next_step}`,
        factsText(c.facts),
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n\n");
}

// ---------- rendering ----------

function renderHtml(
  chats: ChatReport[],
  overview: DayOverview | null,
  windowStart: number,
  windowEnd: number,
  warnings: string[],
): string {
  const tz = config.timezone;
  const totalMsgs = chats.reduce((n, c) => n + c.messages.length, 0);
  const counts = new Map<string, number>();
  for (const c of chats) {
    const label = c.summary ? OUTCOME_LABEL[c.summary.outcome] : "No summary";
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const countLine = [...counts.entries()].map(([k, v]) => `${v} ${escapeHtml(k.toLowerCase())}`).join(" · ");

  const list = (items: string[]) =>
    items.length ? `<ul style="margin:4px 0 0 18px;padding:0">${items.map((i) => `<li>${escapeHtml(i)}</li>`).join("")}</ul>` : "";

  const warningHtml = warnings.length
    ? `<div style="background:#fff8c5;border:1px solid #d4a72c;border-radius:6px;padding:10px 12px;margin:12px 0">${warnings
        .map((w) => `⚠️ ${escapeHtml(w)}`)
        .join("<br>")}</div>`
    : "";

  const overviewHtml = overview
    ? `<h2 style="font-size:18px;margin:16px 0 4px">${escapeHtml(overview.headline)}</h2>
       <p style="margin:4px 0 12px">${escapeHtml(overview.summary)}</p>
       ${overview.needs_attention.length ? `<p style="margin:8px 0 0"><strong>Needs attention</strong></p>${list(overview.needs_attention)}` : ""}
       ${overview.patterns.length ? `<p style="margin:8px 0 0"><strong>Patterns</strong></p>${list(overview.patterns)}` : ""}`
    : "";

  const chatHtml = chats
    .map((c) => {
      const s = c.summary;
      const badge = s
        ? `<span style="background:${OUTCOME_COLOR[s.outcome]};color:#fff;border-radius:10px;padding:2px 8px;font-size:12px">${escapeHtml(OUTCOME_LABEL[s.outcome])}</span>`
        : "";
      const prio = s?.priority === "high" ? ` <span style="color:#cf222e;font-size:12px;font-weight:bold">HIGH PRIORITY</span>` : "";

      const summaryBlock = s
        ? `<p style="margin:6px 0"><strong>Wanted:</strong> ${escapeHtml(s.customer_need)}</p>
           <p style="margin:6px 0"><strong>What happened:</strong> ${escapeHtml(s.what_happened)}</p>
           <p style="margin:6px 0"><strong>Why it ended here:</strong> ${escapeHtml(s.outcome_reason)}</p>
           ${s.unanswered_questions.length ? `<p style="margin:6px 0 0"><strong>Unanswered questions:</strong></p>${list(s.unanswered_questions)}` : ""}
           <p style="margin:6px 0"><strong>Our handling:</strong> ${escapeHtml(s.staff_response)}</p>
           <p style="margin:6px 0"><strong>Customer mood:</strong> ${escapeHtml(s.customer_mood)}</p>
           <p style="margin:6px 0"><strong>Next step:</strong> ${escapeHtml(s.next_step)}</p>`
        : `<p style="margin:6px 0;color:#cf222e">AI summary failed: ${escapeHtml(c.summaryError ?? "unknown error")}</p>`;

      const f = c.facts;
      const factsBlock = `<p style="margin:6px 0;color:#57606a;font-size:13px">
        ${f.customerMessages} from customer · ${f.agencyMessages} from us · first reply ${escapeHtml(fmtMinutes(f.firstReplyMinutes))} · longest wait ${escapeHtml(fmtMinutes(f.longestWaitMinutes))}
        ${f.waitingOnAgencyMinutes !== null ? `<br><strong style="color:#bf3989">Still waiting on us for ${escapeHtml(fmtMinutes(f.waitingOnAgencyMinutes))}</strong>` : ""}
        ${c.possibleGap ? `<br><strong style="color:#9a6700">Some messages may be missing (more than 20 arrived between two checks).</strong>` : ""}
      </p>`;

      const rows = c.messages
        .map((m) => {
          const who = m.from_business ? "Us" : escapeHtml(c.customer);
          const bg = m.from_business ? "#ddf4ff" : "#f6f8fa";
          return `<tr><td style="vertical-align:top;color:#57606a;font-size:12px;white-space:nowrap;padding:4px 8px 4px 0">${escapeHtml(
            formatLocal(m.created_ms, tz),
          )}</td><td style="vertical-align:top;font-size:12px;font-weight:bold;white-space:nowrap;padding:4px 8px 4px 0">${who}</td><td style="background:${bg};border-radius:6px;padding:4px 8px;font-size:13px;white-space:pre-wrap">${escapeHtml(
            messageText(m),
          )}</td></tr>`;
        })
        .join("");

      return `<div style="border:1px solid #d0d7de;border-radius:8px;padding:12px 14px;margin:14px 0">
        <div style="font-size:16px;font-weight:bold">${escapeHtml(c.customer)} ${badge}${prio}</div>
        ${summaryBlock}
        ${factsBlock}
        <details open><summary style="cursor:pointer;font-size:13px;color:#0969da">Messages (${c.messages.length})</summary>
          <table style="border-collapse:separate;border-spacing:0 4px;width:100%;margin-top:6px">${rows}</table>
        </details>
      </div>`;
    })
    .join("");

  const empty = chats.length === 0 ? `<p>No Instagram conversations in this period.</p>` : "";

  return `<!doctype html><html><body style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1f2328;max-width:760px;margin:0 auto;padding:16px">
    <div style="font-size:13px;color:#57606a">Instagram DM report · ${escapeHtml(formatLocal(windowStart, tz))} → ${escapeHtml(formatLocal(windowEnd, tz))}</div>
    <div style="font-size:14px;margin-top:4px"><strong>${chats.length}</strong> conversations · <strong>${totalMsgs}</strong> messages${countLine ? ` · ${countLine}` : ""}</div>
    ${warningHtml}
    ${overviewHtml}
    ${empty}
    ${chatHtml}
    <p style="font-size:11px;color:#8c959f;margin-top:24px">Generated by Leonova. AI summaries can be wrong; check the messages before acting. Instagram only exposes text, so photos, voice notes and shares appear as placeholders.</p>
  </body></html>`;
}

function renderText(chats: ChatReport[], overview: DayOverview | null, windowStart: number, windowEnd: number, warnings: string[]): string {
  const tz = config.timezone;
  const out: string[] = [`Instagram DM report, ${formatLocal(windowStart, tz)} -> ${formatLocal(windowEnd, tz)}`, ""];
  for (const w of warnings) out.push(`WARNING: ${w}`);
  if (overview) {
    out.push(overview.headline, "", overview.summary, "");
    if (overview.needs_attention.length) out.push("Needs attention:", ...overview.needs_attention.map((i) => `- ${i}`), "");
    if (overview.patterns.length) out.push("Patterns:", ...overview.patterns.map((i) => `- ${i}`), "");
  }
  if (chats.length === 0) out.push("No Instagram conversations in this period.");
  for (const c of chats) {
    const s = c.summary;
    out.push("----------------------------------------");
    out.push(`${c.customer}${s ? ` [${OUTCOME_LABEL[s.outcome]}${s.priority === "high" ? ", HIGH PRIORITY" : ""}]` : ""}`);
    if (s) {
      out.push(`Wanted: ${s.customer_need}`, `What happened: ${s.what_happened}`, `Why: ${s.outcome_reason}`);
      if (s.unanswered_questions.length) out.push(`Unanswered: ${s.unanswered_questions.join("; ")}`);
      out.push(`Our handling: ${s.staff_response}`, `Mood: ${s.customer_mood}`, `Next step: ${s.next_step}`);
    } else {
      out.push(`AI summary failed: ${c.summaryError ?? "unknown error"}`);
    }
    out.push(factsText(c.facts), "");
    for (const m of c.messages) {
      out.push(`[${formatLocal(m.created_ms, tz)}] ${m.from_business ? "Us" : c.customer}: ${messageText(m)}`);
    }
    out.push("");
  }
  return out.join("\n");
}

// ---------- entry point ----------

export interface ReportOptions {
  /** Write report-preview.html instead of emailing, and don't advance the report window. */
  preview?: boolean;
  /** Set by the scheduler: marks today's scheduled report as done. Manual runs leave it alone. */
  scheduled?: boolean;
}

export async function runReport(options: ReportOptions = {}): Promise<void> {
  const warnings: string[] = [];

  // Pull the latest messages first so the report is up to date.
  try {
    await poll();
  } catch (err) {
    const msg = errorMessage(err).split("\n")[0] ?? "unknown error";
    warnings.push(`The final Instagram check before this report failed, so the latest messages may be missing: ${msg}`);
    logError("Pre-report poll failed:", msg);
  }

  const lastOk = getStateNumber("last_poll_ok_ms");
  if (lastOk && Date.now() - lastOk > 3 * config.pollIntervalMinutes * 60 * 1000) {
    warnings.push(`Instagram hasn't been checked successfully since ${formatLocal(lastOk, config.timezone)}.`);
  }

  const windowEnd = Date.now();
  const windowStart = getStateNumber("last_report_end_ms") ?? windowEnd - 24 * 3600 * 1000;

  const chats = await buildChats(windowStart, windowEnd);
  let overview: DayOverview | null = null;
  if (chats.length > 0) {
    try {
      overview = await summarizeDay(digestForOverview(chats));
    } catch (err) {
      warnings.push(`AI day overview failed: ${errorMessage(err).split("\n")[0]}`);
    }
  }

  const html = renderHtml(chats, overview, windowStart, windowEnd, warnings);
  const text = renderText(chats, overview, windowStart, windowEnd, warnings);
  const localDate = zonedParts(new Date(windowEnd), config.timezone).date;
  const subject = `Instagram report ${localDate}: ${chats.length} conversation${chats.length === 1 ? "" : "s"}${
    overview ? ` · ${overview.headline}` : ""
  }`.slice(0, 200);

  if (options.preview) {
    writeFileSync("report-preview.html", html);
    log(`Preview written to report-preview.html (${chats.length} conversations). Nothing was emailed.`);
    return;
  }

  await sendEmail(subject, html, text);
  setState("last_report_end_ms", String(windowEnd));
  if (options.scheduled) setState("last_report_local_date", localDate);
  log(`Report sent: ${chats.length} conversations`);

  const removed = applyRetention();
  if (removed > 0) log(`Retention: deleted ${removed} messages older than ${config.retentionDays} days`);
}

export function lastReportLocalDate(): string | undefined {
  return getState("last_report_local_date");
}
