import { config } from "./config.js";
import { sleep } from "./util.js";

const OUTCOMES = ["booked", "likely_to_book", "in_progress", "waiting_on_customer", "waiting_on_agency", "lost", "info_only", "spam_or_irrelevant", "unclear"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export interface ChatSummary {
  customer_need: string;
  outcome: Outcome;
  outcome_reason: string;
  what_happened: string;
  unanswered_questions: string[];
  staff_response: string;
  customer_mood: string;
  next_step: string;
  priority: "high" | "normal" | "low";
}

export interface DayOverview {
  headline: string;
  summary: string;
  needs_attention: string[];
  patterns: string[];
}

const chatSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "customer_need",
    "outcome",
    "outcome_reason",
    "what_happened",
    "unanswered_questions",
    "staff_response",
    "customer_mood",
    "next_step",
    "priority",
  ],
  properties: {
    customer_need: { type: "string", description: "What the customer wanted: destination, dates, people, budget, or other request. One or two sentences." },
    outcome: { type: "string", enum: OUTCOMES },
    outcome_reason: { type: "string", description: "Why the chat ended where it did. For lost or stalled chats, the most likely reason, marked as a guess when it is one." },
    what_happened: { type: "string", description: "Short narrative of the conversation in 2-4 sentences." },
    unanswered_questions: { type: "array", items: { type: "string" }, description: "Customer questions the agency did not answer. Empty if none." },
    staff_response: { type: "string", description: "How well the agency handled it: speed, clarity, missed chances. One or two sentences." },
    customer_mood: { type: "string", description: "Customer tone in a few words." },
    next_step: { type: "string", description: "The single most useful next action for the agency." },
    priority: { type: "string", enum: ["high", "normal", "low"], description: "high = money at risk or a customer waiting on the agency." },
  },
};

const overviewSchema = {
  type: "object",
  additionalProperties: false,
  required: ["headline", "summary", "needs_attention", "patterns"],
  properties: {
    headline: { type: "string", description: "One line summing up the day." },
    summary: { type: "string", description: "3-5 sentence overview of the day's Instagram conversations." },
    needs_attention: { type: "array", items: { type: "string" }, description: "Specific chats or actions that need follow-up, each naming the customer." },
    patterns: { type: "array", items: { type: "string" }, description: "Recurring questions, objections or problems worth noticing. Empty if none." },
  },
};

const BASE_INSTRUCTIONS = () =>
  `You review Instagram direct-message conversations for ${config.businessContext}. ` +
  "You only analyse; you never write replies to customers. " +
  "Chats may be in Azerbaijani, Russian, English or a mix. Always write your analysis in English. " +
  "Be concrete and brief. Do not invent facts that are not in the messages; when you infer a reason, say it is likely rather than certain.";

async function callModel<T>(instructions: string, input: string, schemaName: string, schema: object): Promise<T> {
  const body = {
    model: config.openai.model,
    instructions,
    input,
    reasoning: { effort: config.openai.reasoningEffort },
    text: { format: { type: "json_schema", name: schemaName, schema, strict: true } },
  };

  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.openai.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(120_000),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: { message?: string };
        output_text?: string;
        output?: { type: string; content?: { type: string; text?: string; refusal?: string }[] }[];
      };
      if (!res.ok) {
        const err = new Error(`OpenAI ${res.status}: ${data.error?.message ?? res.statusText}`);
        if (res.status === 429 || res.status >= 500) {
          lastError = err;
          await sleep(5000 * attempt);
          continue;
        }
        throw err;
      }
      const text =
        data.output_text ??
        (data.output ?? [])
          .filter((item) => item.type === "message")
          .flatMap((item) => item.content ?? [])
          .map((c) => c.text ?? "")
          .join("");
      if (!text) throw new Error("OpenAI returned no text output");
      return JSON.parse(text) as T;
    } catch (err) {
      lastError = err;
      if (err instanceof Error && err.message.startsWith("OpenAI 4") && !err.message.startsWith("OpenAI 429")) {
        throw err;
      }
      if (attempt < 3) await sleep(3000 * attempt);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export function summarizeChat(transcript: string, facts: string): Promise<ChatSummary> {
  return callModel<ChatSummary>(
    BASE_INSTRUCTIONS() +
      " You get one conversation. Lines marked (earlier) happened before today's report window and are context only; focus on what happened today.",
    `Facts computed from timestamps:\n${facts}\n\nConversation:\n${transcript}`,
    "chat_summary",
    chatSchema,
  );
}

export function summarizeDay(digest: string): Promise<DayOverview> {
  return callModel<DayOverview>(
    BASE_INSTRUCTIONS() + " You get short summaries of every conversation from one day. Write the day overview for the agency owner.",
    digest,
    "day_overview",
    overviewSchema,
  );
}
