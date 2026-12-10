# Google Chat Gateway

Connects Google Chat to AI Maestro agents. People DM the app or @mention it in a space; the
gateway routes the message to an agent over AMP and posts the agent's answer back in the same
thread. Agents can also start a conversation with a person or a space.

Events arrive through **Cloud Pub/Sub (pull)**, so the gateway needs **no public URL, tunnel or
open port**. It talks to Google over outbound HTTPS only.

> Status: firm mode (below) is being run live at one firm: one shared app, Pub/Sub pull, staff
> DMs going to the firm's own app. The other modes are tested with fake events only. Items marked
> **(unverified)** below are the ones to check first on a new deployment.

## Two ways to give agents an identity

Google allows **one Chat app per Cloud project**, and the app is what people see (name and
avatar). A Chat app cannot post under another name. So:

| Mode | What people see | Cloud setup | Routing |
|---|---|---|---|
| **Shared app** | One app (say "AI Maestro"). Replies read `**[agent]** text` | One project | `@AIM:agent-name` tag, else the agent already answering the thread, else `AMP_DEFAULT_AGENT` |
| **Dedicated app per agent** | Each agent is its own app, with its own name and avatar | One project per agent | The app's agent, always; tags are ignored |

The shared-app prefix is standard Markdown bold (`**[agent]**`). Chat apps now default to standard Markdown, where the older `*[agent]*` renders as italic.

Both can run in one gateway process (`bots.json` below): for example one dedicated app for the
agent a customer talks to, and one shared app for the internal team.

## Set up one app

You need a Google Workspace account (Business or Enterprise) and a Cloud project with billing
enabled.

1. **Enable APIs** in the project: *Google Chat API* and *Cloud Pub/Sub API*.
2. **Pub/Sub:** create a topic (one per app) and a **pull subscription** on it.
3. **Service account:** create one, download a JSON key, and give it the *Pub/Sub Subscriber*
   role on the subscription. The same key lets the gateway post messages (scope `chat.bot`,
   which the app grants itself; no admin approval needed).
4. **Let Chat publish to the topic.** Chat API → Configuration → connection settings → Cloud
   Pub/Sub, enter the topic. Then grant *Pub/Sub Publisher* on the topic to:
   - the service account email shown there, if the app is built as a Workspace add-on (the
     default), or
   - `chat-api-push@system.gserviceaccount.com`, if you clear "Build this Chat app as a
     Google Workspace add-on".
   The gateway reads both event formats.
5. **Configure the app** (Chat API → Configuration): name (up to 25 characters), avatar (HTTPS
   URL of a square PNG or JPEG), description, turn on *Interactive features* and *Join spaces
   and group conversations*, and set *Visibility* (up to five people or Google Groups while
   testing).
6. **Run the gateway** (below), then open Google Chat → *New chat* → find the app → send a
   message.

### Reaching everyone in the company

While testing, visibility is limited to the people and groups you list. For the whole domain
publish the app to your organization in the Workspace Marketplace SDK and have an admin
install it (admins can install a Chat app for users so it shows up in their direct messages).
This is a Google Workspace admin task and depends on the customer's edition and policies
**(unverified for your tenant)**.

## Run

```bash
cd google-chat-gateway
cp .env.example .env     # fill in project, subscription, key file, default agent
npm install
npm start                # or: pm2 start ecosystem.config.cjs
```

On first start the gateway registers itself with AI Maestro (`AMP_MAESTRO_URL`) as the bridge
agent `gchat-bot` and writes `AMP_API_KEY` into `.env`. It must run on the same host as that
agent's AMP inbox, like the Slack gateway.

**Tenant.** `AMP_TENANT` is optional: when unset, the gateway reads the organization from AI Maestro (`GET /api/organization`) and registers under it.
Set `AMP_TENANT` only to force a specific tenant. If AI Maestro rejects the tenant and names the expected one, the gateway retries once with it.
If AI Maestro has no organization yet, the gateway prints how to set it (dashboard, or `POST /api/organization {"organization":"<name>"}`) and
retries with backoff (at most once a minute) until it is set, instead of crash-looping.

### Several apps (`bots.json`)

Set `GCHAT_BOTS_FILE=./bots.json` instead of the three single-app variables. See
`bots.example.json`: each entry is `id`, `projectId`, `subscriptionId`, optional
`credentialsFile`, and optional `agent`. With `agent` the app is dedicated to that agent
(name or AMP address); without it the app is shared and uses tags.

## Talking to agents

- **Direct message** the app. In a dedicated app that is the agent. In a shared app add
  `@AIM:agent-name` to pick one; replies in a thread stay with that agent.
- **In a space**, @mention the app (Chat only delivers @mentions and slash commands in spaces,
  and every message in a DM).
- Messages from people on `OPERATOR_GCHAT_USERS` go through as typed. Everyone else's are
  scanned for prompt-injection patterns and wrapped as untrusted data
  (`<external-content source="google-chat" ...>`), as in the other gateways.

## Agents starting a conversation

An agent sends an AMP message to `gchat-bot` with `context.gchat.to`:

```json
{ "gchat": { "to": "ana@company.com" } }
```

`to` is `spaces/AAAA` (a space the app is in), `users/123` or an email (the direct message with
that person; they have to have opened the app once, or an admin installed it for them
**(email lookup unverified)**). `context.gchat.bot` picks the app; without it the gateway uses
the app dedicated to the sending agent, else the only app. A human reply in that thread comes
back to the same agent.

## Limits and differences from Slack

- No "typing" or reaction on receipt: reactions need user authentication, which an app does not
  have. The reply is the acknowledgement.
- A message is at most 32,000 bytes; longer answers are split into several messages in the thread.
- Pub/Sub delivers at least once and Chat may retry; the gateway ignores an event it has seen in
  the last 24 hours (kept on disk, so a restart does not forward twice).
- Messages from other apps are ignored, so two apps in one space cannot loop.
- Files people upload are forwarded (at most 10 per message, 25 MB each; over the limit the sender
  is told and the message is not forwarded). Google Drive files cannot be opened as the app: the
  sender is told once and that file is dropped. To AMP agents files go through AI Maestro's
  attachment upload (`payload.attachments`, the same flow as the Lark gateway); to the firm app
  as base64.

## Durability

Every Pub/Sub event is written to a queue in `STATE_DIR` (default `./data`, mode 0700, files
0600) **before** it is acked. A worker drains the queue in order per space; a failure (firm app
or AI Maestro down, a Chat API error) is retried with exponential backoff kept in the queue file
(`attempts`, `next_at`, first retry after `INBOUND_RETRY_BASE_MS`, default 30 s, capped at 30
minutes). After 8 attempts or 24 hours the event moves to `STATE_DIR/undeliverable-inbound/`
with a `.reason.json`, and the sender gets one notice ("I couldn't reach the firm app. Try again
in a moment."). On restart the queue resumes. The thread store (`thread-store.json`, 5000
entries, 30 days) and the firm thread map live there too and are saved on every change. With
Docker, mount a volume on `STATE_DIR` (`/app/data` in the image).

## Firm mode

For a firm whose people talk to their own agents through a firm app, with Google Chat as one more
door into the same conversation. One shared Chat app (say "Noto") for the Workspace domain:

- A **DM** to the app is POSTed to the firm app (`FIRM_INBOUND_URL`). The firm app hands it to
  that person's agent and answers later through `POST /api/firm/deliver`.
- An **admin** (`GCHAT_ADMINS`) who starts a DM with `@AIM:agent-name` reaches that AI Maestro
  agent over AMP instead. Anyone else's tag goes to the firm app as typed. In a firm DM only the
  tag routes to AMP (no thread affinity), so admins tag each message meant for an agent.
- In a **space**, an @mention from a non-admin gets one pointer line (`GROUP_POINTER`, default
  "Please DM me to reach your agent."); admins reach AMP agents as in a shared app.
- A sender whose email is outside `FIRM_EMAIL_DOMAINS` gets a polite refusal and nothing is
  forwarded. Firm-bound text is **not** wrapped in `<external-content>` (staff are authenticated
  people to the firm); it is still scanned and the flags travel with it.
- When the app is added to a DM it says: "Hi! I'm Noto. Message me here and your agent will
  answer, the same conversation as in the app (`FIRM_APP_URL`)."

Turn it on with `FIRM_INBOUND_URL` (https, or http on loopback) and `FIRM_GATEWAY_TOKEN` (at least
32 characters, used in both directions), plus `FIRM_EMAIL_DOMAINS` (required). Optional:
`FIRM_APP_URL`, `FIRM_APP_NAME` (default Noto), `FIRM_BOT` (which bot, default the first),
`GROUP_POINTER`, `FIRM_BOLD_STYLE`, `FIRM_REPLY_IN_THREAD`, `FIRM_POST_SPACES` (see space-post). `AMP_DEFAULT_AGENT` is not needed for the firm bot.

### Gateway -> firm app

`POST FIRM_INBOUND_URL`, `Authorization: Bearer <FIRM_GATEWAY_TOKEN>`, timeout 30 s:

```json
{
  "email": "ana@company.com",
  "text": "the message (argumentText when Chat gives one)",
  "message_name": "spaces/AAAA/messages/BBBB",
  "space": "spaces/AAAA",
  "attachments": [{ "filename": "cv.pdf", "mime": "application/pdf", "data_base64": "..." }],
  "security_flags": ["instruction_override"]
}
```

`message_name` is the idempotency key: the gateway may POST the same message again after a
restart or a timeout. Answers:

| Firm app answers | Gateway does |
|---|---|
| 200 `{"status":"sent","agent":"…","chat_message":"…","thread":"…"}` | Nothing in Chat (the agent answers later). Remembers firm `thread` -> this Chat thread |
| 4xx `{"status":"refused","reply":"…"}` | Posts `reply` in the DM (same thread). Done |
| other 4xx (not 408/429) | Parks the message, tells the sender once |
| 5xx, 408, 429, network error, timeout | Retries (see Durability); after 8 attempts or 24 h: "I couldn't reach the firm app. Try again in a moment." |

### Firm app -> gateway: `POST /api/firm/deliver`

`Authorization: Bearer <FIRM_GATEWAY_TOKEN>` (not `ADMIN_TOKEN`; compared in constant time).
Without firm mode the endpoint answers 404.

```json
{ "email": "ana@company.com", "text": "Markdown-ish reply", "message_id": "42", "agent": "ana-agent", "thread": "firm-thread-7" }
```

- The DM is found by Chat user id. Under app auth `spaces.findDirectMessage` refuses an email
  ("doesn't support access to user information using email aliases"), so every human event in a
  DM (a message, or opening the app) records email -> `users/<id>` and the DM space in
  `STATE_DIR/dm-directory.json`. Someone the gateway has never seen in a DM gets 409 `no_dm`.
- Text is converted for Chat: `[text](https://url)` -> `<https://url|text>`, `**bold**` ->
  `*bold*`, code left alone. Set `FIRM_BOLD_STYLE=double` when the app's markup syntax is
  Markdown (Chat API configuration): the text is then posted as written. Over 4000 characters it
  is split into several messages.
- Each message is created with `requestId=firm-<message_id>` (`-2`, `-3` … for later parts), so a
  retry never posts twice; a 409 ALREADY_EXISTS counts as success.
- Answers go inline in the DM (a DM reads as one conversation). With `FIRM_REPLY_IN_THREAD=true`,
  if `thread` is a firm thread the gateway has seen, the reply goes in that Chat thread
  (`REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD`), else in a new message. No `[agent]` prefix: the reply
  is from the app.

| Status | Body | Meaning |
|---|---|---|
| 200 | `{"name":"spaces/…/messages/…"}` | Posted (`name` is empty when Google reported a duplicate) |
| 400 | `{"error":"bad_request"}` | email, text and message_id are required |
| 401 | `{"error":"unauthorized"}` | Wrong or missing token |
| 403 | `{"error":"domain_not_allowed"}` | Email outside `FIRM_EMAIL_DOMAINS` |
| 409 | `{"error":"no_dm","detail":"<email> has not opened a chat with the app"}` | Nothing to post into |
| 422 | `{"error":"chat_rejected"}` | Google refused this message (do not retry) |
| 502 | `{"error":"chat_unavailable"}` | Chat API 5xx, auth or network: retry |

### Firm app -> gateway: `POST /api/firm/space-post`

The firm app posts an announcement (its "What's new" notes) into a Chat space, as the app. Same
`Authorization: Bearer <FIRM_GATEWAY_TOKEN>` as deliver; 404 without firm mode.

```json
{ "space": "spaces/AAAA", "text": "Markdown-ish text", "post_id": "wn-2026-12-10-calendar" }
```

- The Chat app must be a **member of the space** (add it from the space's "Apps & integrations").
  Otherwise Google refuses and the gateway answers 409 `not_in_space`.
- Optional `FIRM_POST_SPACES` (comma list of `spaces/…`, case kept): when set, only those spaces;
  others answer 403 `space_not_allowed`. Unset: any space the app is a member of.
- A new message (no thread). Same Markdown conversion and 4000-character split as deliver; later
  parts go in the first part's thread.
- Each part is created with `requestId=firm-post-<post_id>` (`-2`, `-3` …), so a retry never posts
  twice; a 409 ALREADY_EXISTS counts as success.

| Status | Body | Meaning |
|---|---|---|
| 200 | `{"name":"spaces/…/messages/…"}` | Posted (`name` is empty when Google reported a duplicate) |
| 400 | `{"error":"bad_request"}` | space (`spaces/…`), text and post_id are required |
| 401 | `{"error":"unauthorized"}` | Wrong or missing token |
| 403 | `{"error":"space_not_allowed"}` | Space outside `FIRM_POST_SPACES` |
| 409 | `{"error":"not_in_space"}` | The app is not a member of the space (Chat 403/404) |
| 422 | `{"error":"chat_rejected"}` | Google refused this message (do not retry) |
| 502 | `{"error":"chat_unavailable"}` | Chat API 5xx, auth or network: retry |

### Google Cloud setup for firm mode

On top of "Set up one app" above:

1. Chat API -> Configuration: name and avatar of the firm's app, *Interactive features* on,
   *Receive 1:1 messages* on, connection: Cloud Pub/Sub topic.
2. Visibility: the firm's domain (or a Google Group of staff). For everyone to have the app in
   their DMs without searching for it, publish it to the organization in the Workspace
   Marketplace SDK and have an admin install it for the domain. Until a person has a DM with the
   app, deliveries to them answer 409 `no_dm`.
3. The service account needs no domain-wide delegation: `chat.bot` covers posting,
   `spaces.findDirectMessage` and downloading uploaded attachments as the app.
4. Pub/Sub: keep the default ack deadline (the gateway acks right after writing to disk); keep
   message retention at least a day.

## Owner checks on agent messages (AMP)

With `GCHAT_ADMINS` set or firm mode on, the outbound poller applies the Lark gateway's rules:

- A **reply** is posted only if it answers a thread the gateway stored (`in_reply_to`, or the
  space/thread in `context.gchat` recorded for that agent) **and** its sender's full AMP address
  equals the agent recorded on that thread. The destination comes from the store, never from the
  message.
- An **agent-started** message (`context.gchat.to`) is allowed only to an admin's email (or
  `users/<id>` listed in `GCHAT_ADMINS`). Not to spaces, not to anyone else.
- Everything else is moved to `undeliverable/` (next to the AMP inbox) with a `.reason.json`,
  never posted. Without admins and firm mode the old, unchecked behaviour stays (with a warning
  at startup).

## Management API (127.0.0.1 by default)

Binds to `127.0.0.1` unless `BIND_ADDRESS` (or `HOST`) is set; the Docker image sets `0.0.0.0` and compose publishes
the port on `127.0.0.1` only. A non-loopback bind with no `ADMIN_TOKEN` logs a security warning at startup.

`GET /health` (public: bots, firm mode on/off, inbound queue depth), `POST /api/firm/deliver` and
`POST /api/firm/space-post` (firm token, see Firm mode), then behind `Authorization: Bearer $ADMIN_TOKEN`: `GET /api/config`,
`GET /api/stats` (with `counters`: firmForwards, firmDeliveries, firmRefusals, firmSpacePosts, parkedInbound,
parkedOutbound, queueDepth), `GET /api/activity`.

Logs never carry message text beyond an 80-character clip, nor tokens; emails are masked
(`a***@company.com`).

## Layout

`events.ts` (both event formats) · `routing.ts` (which agent) · `inbound.ts` (Pub/Sub → queue → firm or AMP) ·
`inbound-queue.ts` (durable queue) · `dedupe.ts` · `firm.ts` (firm forward, deliver endpoint, Markdown) ·
`attachments.ts` (media download, limits, AMP upload) ·
`outbound.ts` (AMP inbox → Chat, retry, undeliverable folder) · `chat-client.ts` (REST) ·
`target.ts` (spaces, users, emails) · `content-security.ts` · `thread-store.ts` ·
`retry-policy.ts` · `amp-bootstrap.ts`. Tests: `npm test`.
