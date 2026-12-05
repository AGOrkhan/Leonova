#!/usr/bin/env node
import { config, requireConfig } from "./config.js";
import { sendEmail } from "./email.js";
import { getMe, getMessage, listConversations, listMessageIds, refreshToken } from "./instagram.js";
import { poll } from "./poll.js";
import { runReport } from "./report.js";
import { startScheduler } from "./scheduler.js";
import { errorMessage, formatLocal, logError, parseMetaTime } from "./util.js";

const HELP = `Leonova - daily Instagram DM report

Commands:
  check          Test the Instagram connection and show whether your own replies come through
  poll           Pull new messages once
  report         Pull, then build and email the report now
  report --preview  Build the report into report-preview.html without emailing
  refresh-token  Refresh the Instagram token now
  test-email     Send a test email through Resend
  start          Run the scheduler (polls + daily report + weekly token refresh)
`;

async function check(): Promise<void> {
  requireConfig("ig");
  const me = await getMe();
  console.log(`Connected as @${me.username ?? "?"} (id ${me.id}${me.user_id ? `, user_id ${me.user_id}` : ""})`);

  const since = Date.now() - 7 * 24 * 3600 * 1000;
  const convs = await listConversations(since, parseMetaTime);
  console.log(`Conversations active in the last 7 days: ${convs.length}`);
  if (convs.length === 0) {
    console.log("Send the account a DM from another Instagram account, reply to it, then run check again.");
    return;
  }

  let sawBusiness = false;
  for (const conv of convs.slice(0, 3)) {
    const ids = await listMessageIds(conv.id);
    console.log(`\nConversation ${conv.id} - ${ids.length} message IDs visible (updated ${formatLocal(parseMetaTime(conv.updated_time), config.timezone)})`);
    for (const ref of ids.slice(0, 6)) {
      const m = await getMessage(ref.id);
      if (!m) continue;
      const isUs = m.from?.username === me.username || m.from?.id === me.id || m.from?.id === me.user_id;
      if (isUs) sawBusiness = true;
      const text = (m.message ?? "[non-text]").replace(/\s+/g, " ").slice(0, 80);
      console.log(`  [${formatLocal(parseMetaTime(m.created_time), config.timezone)}] ${isUs ? "US      " : "CUSTOMER"} @${m.from?.username ?? m.from?.id}: ${text}`);
    }
  }

  console.log(
    sawBusiness
      ? "\nOK: messages sent by the business account are visible, so reports will show both sides."
      : "\nWARNING: no messages from the business account were found in these chats. Reply to a test DM from the Instagram app and run check again. If your replies still don't show, reports will only contain customer messages.",
  );
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case "check":
      await check();
      break;
    case "poll": {
      requireConfig("ig");
      const r = await poll();
      if (!r.skipped) console.log(`${r.conversations} conversations checked, ${r.newMessages} new messages saved`);
      break;
    }
    case "report": {
      const preview = args.includes("--preview");
      requireConfig("ig", "openai", ...(preview ? [] : (["resend"] as const)));
      await runReport({ preview });
      break;
    }
    case "refresh-token": {
      requireConfig("ig");
      const { expiresInDays } = await refreshToken();
      console.log(`Token refreshed, valid for about ${expiresInDays} days.`);
      break;
    }
    case "test-email":
      requireConfig("resend");
      await sendEmail("Leonova test email", "<p>Leonova can send email. ✅</p>", "Leonova can send email.");
      console.log(`Test email sent to ${config.resend.to.join(", ")}`);
      break;
    case "start":
      await startScheduler();
      return; // keep running
    default:
      console.log(HELP);
      if (command && command !== "help" && command !== "--help") process.exitCode = 1;
  }
}

main().catch((err) => {
  logError(errorMessage(err));
  process.exit(1);
});
