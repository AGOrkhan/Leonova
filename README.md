# Leonova

Pulls the Instagram DMs of a business account every 30 minutes and emails one AI-written report a day (21:00 Baku time by default).

The report has a day overview, then each chat with what the customer wanted, what happened, why it ended where it did, unanswered questions, how we handled it, the next step, reply-time stats, and the full message-by-message transcript.

**Read-only.** Leonova never sends anything to customers.

Stack: Node 22.13+ (Node 24 recommended), TypeScript, built-in `node:sqlite` and `fetch`, so there are no runtime dependencies. It uses the official Instagram API (Instagram Login), OpenAI `gpt-6-luna` for summaries and Resend for email.

## 1. Meta setup (one time, ~20 min)

1. Create a free account at [developers.facebook.com](https://developers.facebook.com) and create an app. Pick the Instagram use case.
2. Open **Instagram → API setup with Instagram login**. Add the Instagram Business account, accept the tester invite in Instagram, and make sure the permissions include `instagram_business_basic` and `instagram_business_manage_messages`.
3. Click **Generate token** next to the account and copy it. It lasts 60 days; Leonova refreshes it weekly.
4. If API calls fail while the app is in development mode, switch the app to **Live** (it asks for a privacy policy URL). Business Verification and App Review are not needed for your own account.

## 2. Configure

```bash
cp .env.example .env    # Windows: copy .env.example .env
```

Fill in `IG_ACCESS_TOKEN`, `OPENAI_API_KEY`, `RESEND_API_KEY` and `REPORT_TO`.

Without a verified domain in Resend, the sender `onboarding@resend.dev` can only email the address you signed up to Resend with.

## 3. Test

```bash
npm install
npm run build
npm run check            # Instagram connection + are our own replies visible?
npm run test-email       # Resend works?
npm run report:preview   # builds report-preview.html, emails nothing
```

Run `check` after sending the account a test DM and replying to it from the Instagram app. It should print `OK: messages sent by the business account are visible`.

## 4. Run it on the Windows machine

First make the machine stay awake: **Settings → System → Power → Screen and sleep → Never**. On a laptop, also set the lid to *Do nothing*.

### Option A: Docker (recommended)

```bash
docker compose up -d --build
docker compose logs -f
```

In Docker Desktop settings, turn on **Start Docker Desktop when you sign in**. The container has `restart: unless-stopped`, so it comes back by itself after a reboot once Docker is running. The database lives in `./data`.

### Option B: pm2

```bash
npm install -g pm2
npm run build
pm2 start ecosystem.config.cjs
pm2 save
```

pm2 doesn't start itself on Windows boot. Create a Task Scheduler task with the trigger **At log on**, action `pm2`, arguments `resurrect`.

## Commands

| Command | What it does |
| --- | --- |
| `npm run check` | Test the Instagram connection, show recent messages and who sent them |
| `npm run poll` | Pull new messages once |
| `npm run report` | Pull, then email the report now (doesn't cancel tonight's scheduled one) |
| `npm run report:preview` | Write the report to `report-preview.html` instead of emailing |
| `npm run refresh-token` | Refresh the Instagram token now |
| `npm run test-email` | Send a test email |
| `npm start` | Run the scheduler |

## How it works and known limits

- **Polling every 30 min** gets around Meta's limit that only the **20 newest messages** per conversation can be read. If more than 20 arrive between two polls, older ones are lost and the report flags that chat.
- **First run** only sees what Meta still shows (the last 20 messages per chat), so start it before you rely on the report.
- **Reports cover everything since the previous report.** If the machine was off at 21:00, the report goes out when it comes back the same evening. Otherwise the next day's report covers both days.
- **Errors** (expired token, API failures) email you, at most once every 6 hours per job. A report that never arrives means the machine or Docker is down.
- **Token:** refreshed weekly and stored in `data/leonova.db`. If it expires anyway, generate a new one and put it in `.env`. Leonova notices the change and switches to it.
- **Only text comes through.** Photos, voice notes and shares show as placeholders.
- **Data:** messages are kept for `RETENTION_DAYS` (60), then deleted. Chat text is sent to OpenAI to write the summaries.
- **Group chats** aren't supported by Meta's API.

`data/` and `.env` are gitignored. Never commit them. **This repo is public**: keep secrets and customer data out of it, or make the repo private.
