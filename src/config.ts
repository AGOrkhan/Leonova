import { existsSync } from "node:fs";
import path from "node:path";

// Load .env when present (Docker passes env vars directly via env_file instead).
if (existsSync(".env")) {
  process.loadEnvFile(".env");
}

function str(name: string, fallback?: string): string {
  const value = process.env[name]?.trim();
  if (value) return value;
  if (fallback !== undefined) return fallback;
  return "";
}

function int(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return n;
}

function parseTime(raw: string): { hour: number; minute: number } {
  const match = /^(\d{1,2}):(\d{2})$/.exec(raw);
  if (!match) throw new Error(`REPORT_TIME must look like 21:00, got "${raw}"`);
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) throw new Error(`REPORT_TIME out of range: "${raw}"`);
  return { hour, minute };
}

const timezone = str("TIMEZONE", "Asia/Baku");
// Throws early on an invalid IANA zone.
new Intl.DateTimeFormat("en-GB", { timeZone: timezone });

export const config = {
  ig: {
    token: str("IG_ACCESS_TOKEN"),
    apiVersion: str("IG_API_VERSION", "v26.0"),
  },
  openai: {
    apiKey: str("OPENAI_API_KEY"),
    model: str("OPENAI_MODEL", "gpt-6-luna"),
    reasoningEffort: str("OPENAI_REASONING_EFFORT", "low"),
  },
  resend: {
    apiKey: str("RESEND_API_KEY"),
    from: str("REPORT_FROM", "Leonova <onboarding@resend.dev>"),
    to: str("REPORT_TO")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  },
  timezone,
  reportTime: parseTime(str("REPORT_TIME", "21:00")),
  pollIntervalMinutes: int("POLL_INTERVAL_MINUTES", 30),
  initialLookbackHours: int("INITIAL_LOOKBACK_HOURS", 48),
  retentionDays: int("RETENTION_DAYS", 60),
  businessContext: str("BUSINESS_CONTEXT", "a travel agency that sells through Instagram DMs"),
  dataDir: path.resolve(str("DATA_DIR", "./data")),
};

type Need = "ig" | "openai" | "resend";

/** Throws a readable error listing every missing setting the command needs. */
export function requireConfig(...needs: Need[]): void {
  const missing: string[] = [];
  if (needs.includes("ig") && !config.ig.token) missing.push("IG_ACCESS_TOKEN");
  if (needs.includes("openai") && !config.openai.apiKey) missing.push("OPENAI_API_KEY");
  if (needs.includes("resend")) {
    if (!config.resend.apiKey) missing.push("RESEND_API_KEY");
    if (config.resend.to.length === 0) missing.push("REPORT_TO");
  }
  if (missing.length > 0) {
    throw new Error(`Missing settings in .env: ${missing.join(", ")}`);
  }
}
