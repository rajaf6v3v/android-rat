# Agent Reach

A consent-first outreach agent you run yourself: keep leads, write multi-step
campaigns, and let an agent work the queue — one touch per lead at a time, inside
your send window, never to someone who has not agreed to hear from you.

Everything is local: a JSON store, a tiny HTTP server, and a browser UI. No
dependencies, no build step, no external service. The default transport does not
touch the network at all — it writes what it *would* send into the outbox so you
can inspect it before wiring a real sender.

```bash
npm start          # http://localhost:3000
npm test           # 20 unit tests for the reach rules
```

`PORT`, `HOST`, `REACH_DATA` (store path), `REACH_TZ` (quiet-hour timezone) and
`REACH_TICK_MS` (agent interval, `0` disables) are all overridable.

---

## What it does

| Area | Behaviour |
| --- | --- |
| **Leads** | Add manually or import CSV. Each lead carries a consent record (granted?, source, when). |
| **Campaigns** | Email or SMS, up to 10 steps, each with a delay and `{{merge_fields}}`. |
| **Sequence engine** | Enrolls leads, sends the next due step, reschedules, finishes or stops. |
| **Guardrails** | Consent, suppression list, pacing, daily caps, quiet hours, dedupe. |
| **Replies** | Paste a reply; opt-out wording stops the sequence and suppresses the address permanently. |
| **Audit** | Outbox holds the exact rendered message plus the reason for every skip, and the activity log records each decision. |

### The rules the engine cannot skip

These live in `src/reach.js` (`eligibility()`) and run before every single send:

1. **Consent first.** `lead.consent.granted !== true` → never sent. A lead without
   consent can be stored, but enrolling it is refused and existing enrollments stop.
2. **Suppression list.** Emails/phones on the list are blocked across every campaign,
   even if consent is later flipped to `true`.
3. **Pacing.** At least `minHoursBetweenTouches` (default 20h) between two touches to
   the same lead; earlier attempts are deferred, not dropped.
4. **Quiet hours.** No sends outside the window (default 09:00–20:00, evaluated in the
   configured timezone). Outside it, the queue wakes up at the next opening.
5. **Daily caps.** Per-channel ceiling (default 200 email / 100 SMS per day).
6. **Dedupe.** A `(campaign, lead, step)` that was already sent is never re-sent.

A skipped message always records *why* — `no_consent`, `suppressed`, `quiet_hours`,
`daily_cap`, `pacing`, `missing_email`, … — in the outbox, the activity log and the
API response.

---

## Using it

1. **Leads** → `+ Add lead` (tick the consent box only when it is actually true) or
   `Import CSV` with a header row: `name,email,phone,company,role,tags,consent,source`.
   `consent=true|yes|1|subscribed` marks the lead reachable.
2. **Campaigns** → `+ New campaign`, pick a channel, write steps. `Preview` renders
   every step against a real lead and flags missing merge fields before anything ships.
3. Start the campaign, then `Enroll consented` (or select specific leads under
   **Leads** → `Enroll selected`).
4. Hit **Run agent** (or let the 60-second tick fire). Deferred messages show their
   reason; the Overview tab explains quiet hours and the daily budget.
5. **Outbox** shows exactly what was handed to the transport.

Merge fields: `{{first_name}}`, `{{name}}`, `{{company}}`, `{{role}}`, `{{email}}`,
`{{phone}}`.

---

## Transports

`settings.transport` decides where a rendered message goes:

- `console` *(default)* — no network. Returns a fake transport id; the message body and
  metadata stay in the outbox for inspection. Safe for demos and tests.
- `webhook` — `POST` the message as JSON to `settings.webhookUrl`:
  ```json
  { "channel": "email", "to": "a@b.co", "subject": "…", "body": "…",
    "leadId": "…", "campaignId": "…", "step": 0 }
  ```
  Any non-2xx response marks the message `failed` and retries in 15 minutes.
  Point this at your own SMTP bridge, SMS gateway or CRM — the agent never talks to a
  provider directly, so there are no credentials in this app.

---

## API

All endpoints return JSON; errors are `{ "error": "…" }` with a 4xx status.

```
GET    /api/summary                     counts, rates, 14-day coverage
GET    /api/state                       settings + channel readiness
GET    /api/events?limit=50             activity log
GET    /api/leads?query=&status=        search / filter
POST   /api/leads                       { name, email, phone, company, role, tags, consent }
PATCH  /api/leads/:id                   name, company, role, email, phone, tags, consent
POST   /api/leads/import                { csv }
POST   /api/leads/:id/optout            { text?, channel? }
GET    /api/campaigns                   with per-campaign stats
POST   /api/campaigns                   { name, channel, steps:[{ delayHours, subject, template }] }
PATCH  /api/campaigns/:id               { status: draft|running|paused|archived, name?, steps? }
POST   /api/campaigns/:id/enroll        { all: true } | { leadIds: [...] }
POST   /api/campaigns/:id/preview       { leadId? }
POST   /api/tick                        run one agent pass
POST   /api/inbound                     { leadId, text, channel? } — record a reply
GET    /api/outbox?limit=&status=       rendered messages + skip reasons
GET    /api/enrollments                 queue state
GET    /api/suppression                 suppression list
POST   /api/suppression                 { value, reason }
DELETE /api/suppression/:id             remove an entry
GET    /api/settings                    reach rules
PATCH  /api/settings                    caps, pacing, quiet hours, timezone, transport, keywords
POST   /api/reset                       restore the sample data
```

### Example

```bash
CAM=$(curl -s localhost:3000/api/campaigns | python3 -c "import json,sys;print(json.load(sys.stdin)['campaigns'][0]['id'])")
curl -s -X PATCH localhost:3000/api/campaigns/$CAM -H 'content-type: application/json' -d '{"status":"running"}'
curl -s -X POST  localhost:3000/api/campaigns/$CAM/enroll -H 'content-type: application/json' -d '{"all":true}'
curl -s -X POST  localhost:3000/api/tick -H 'content-type: application/json' -d '{}'
curl -s "localhost:3000/api/outbox?limit=5"
```

---

## Layout

```
server.js            HTTP server: static files, JSON API, 60s agent tick
src/reach.js         pure rules — templates, consent, pacing, caps, quiet hours, CSV
src/engine.js        enroll, tick, inbound replies, reporting
src/store.js         JSON store with atomic writes + sample data
src/transport.js     console / webhook delivery
src/api.js           REST surface and validation
public/              dashboard (vanilla JS, no build)
test/                unit + engine tests (node:test)
data/store.json      created on first run (gitignored)
```

---

## Scope

This is outreach tooling for people who have agreed to be contacted — your own
customers, opt-in signups, webinar attendees, people who gave you a business card
and said yes. It deliberately has no scraped-list import shortcut, no way to bypass
consent, and no hidden transport: consent and the suppression list are enforced in
the engine, not just in the UI, so new campaigns cannot opt out of them.

If you need it to send to real people, plug in a sender you control (the `webhook`
transport), keep the consent source filled in, and check your local rules
(India: TRAI/DND and DPDP Act; EU: GDPR; US: CAN-SPAM/TCPA) — the defaults here are
sane guardrails, not legal advice.
