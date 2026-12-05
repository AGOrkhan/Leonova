import { config, requireConfig } from "./config.js";
import { getStateNumber, setState } from "./db.js";
import { sendErrorEmail } from "./email.js";
import { refreshToken, tokenNeedsRefresh } from "./instagram.js";
import { poll } from "./poll.js";
import { lastReportLocalDate, runReport } from "./report.js";
import { errorMessage, log, logError, zonedParts } from "./util.js";

const TICK_MS = 30_000;
const REPORT_RETRY_MS = 30 * 60 * 1000;
// At most one error email per job per this period, so a broken token doesn't flood your inbox.
const ERROR_EMAIL_COOLDOWN_MS = 6 * 3600 * 1000;

let busy = false;

async function guarded(job: string, fn: () => Promise<unknown>): Promise<boolean> {
  try {
    await fn();
    return true;
  } catch (err) {
    logError(`${job} failed:`, errorMessage(err));
    const key = `last_error_email_ms:${job}`;
    const lastSent = getStateNumber(key) ?? 0;
    if (Date.now() - lastSent > ERROR_EMAIL_COOLDOWN_MS) {
      setState(key, String(Date.now()));
      await sendErrorEmail(job, err);
    }
    return false;
  }
}

function reportIsDue(now: Date): boolean {
  const local = zonedParts(now, config.timezone);
  const { hour, minute } = config.reportTime;
  const pastTime = local.hour > hour || (local.hour === hour && local.minute >= minute);
  if (!pastTime || lastReportLocalDate() === local.date) return false;
  const lastFail = getStateNumber("report_last_fail_ms") ?? 0;
  return now.getTime() - lastFail > REPORT_RETRY_MS;
}

async function tick(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    const now = new Date();

    if (tokenNeedsRefresh(now.getTime())) {
      await guarded("token refresh", refreshToken);
    }

    if (reportIsDue(now)) {
      log("Report time reached");
      const ok = await guarded("daily report", () => runReport({ scheduled: true }));
      if (!ok) setState("report_last_fail_ms", String(Date.now()));
      return; // runReport already polled
    }

    const lastPoll = getStateNumber("last_poll_started_ms") ?? 0;
    if (now.getTime() - lastPoll >= config.pollIntervalMinutes * 60 * 1000) {
      await guarded("poll", poll);
    }
  } finally {
    busy = false;
  }
}

export async function startScheduler(): Promise<void> {
  requireConfig("ig", "openai", "resend");
  const { hour, minute } = config.reportTime;
  log(
    `Leonova started. Polling every ${config.pollIntervalMinutes} min, report daily at ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")} ${config.timezone}.`,
  );

  await tick();
  const timer = setInterval(() => void tick(), TICK_MS);

  const stop = (signal: string) => {
    log(`${signal} received, stopping`);
    clearInterval(timer);
    // Give a running job a moment to finish its current write.
    const waitForIdle = setInterval(() => {
      if (!busy) {
        clearInterval(waitForIdle);
        process.exit(0);
      }
    }, 250);
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));
}
