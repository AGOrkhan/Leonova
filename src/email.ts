import { config } from "./config.js";
import { errorMessage, escapeHtml, logError, sleep } from "./util.js";

export async function sendEmail(subject: string, html: string, text: string): Promise<void> {
  const payload = {
    from: config.resend.from,
    to: config.resend.to,
    subject,
    html,
    text,
  };

  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.resend.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(30_000),
      });
      if (res.ok) return;
      const body = await res.text();
      const err = new Error(`Resend ${res.status}: ${body}`);
      if (res.status !== 429 && res.status < 500) throw err;
      lastError = err;
    } catch (err) {
      lastError = err;
      if (err instanceof Error && /^Resend 4(?!29)/.test(err.message)) throw err;
    }
    if (attempt < 3) await sleep(5000 * attempt);
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** Best effort: tells you something broke. Never throws. */
export async function sendErrorEmail(job: string, err: unknown): Promise<void> {
  if (!config.resend.apiKey || config.resend.to.length === 0) return;
  const detail = errorMessage(err);
  const tokenHint = /code 190|401|access token/i.test(detail)
    ? "\n\nThis looks like an Instagram token problem. Generate a new token in the Meta App Dashboard, put it in IG_ACCESS_TOKEN in .env and restart Leonova."
    : "";
  const text = `Leonova job "${job}" failed at ${new Date().toISOString()}.\n\n${detail}${tokenHint}`;
  try {
    await sendEmail(
      `[Leonova] ${job} failed`,
      `<pre style="font-family:monospace;white-space:pre-wrap">${escapeHtml(text)}</pre>`,
      text,
    );
  } catch (mailErr) {
    logError("Could not send error email:", errorMessage(mailErr));
  }
}
