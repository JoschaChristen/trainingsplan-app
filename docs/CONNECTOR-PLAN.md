# Plan: server sync and Claude connector

Status: plan, not implemented. Owner decision of 28.11.2026: data may live on a
server; Claude should be usable through the owner's Claude Team plan (no separate
API credits); the app must keep working on its own, independent of Claude.

## 1. Goal

1. The owner asks Claude in the Claude app (Android or web) things like
   "Was ist mein nächstes Workout?" or sends a screenshot of a workout, and Claude
   answers from the owner's real data: profile, goals, 1RMs, history, skills.
2. Claude can put a workout into the app, but only as a **draft**. The owner
   accepts it with one tap in the app (SPEC §1.3 "the app calculates, the AI
   suggests" stays).
3. An **athlete profile** (goals, can / cannot, limitations, equipment, schedule)
   tells Claude what the app cannot derive from the logs.
4. The app stays a standalone PWA: offline logging, local backup export and the
   optional OpenRouter features keep working without the server and without Claude.

Why this shape: a Claude subscription cannot pay for API calls made by the app
(subscription and API are billed separately; using subscription sign-ins in other
apps is not allowed). The supported way to use the subscription is the other
direction: Claude calls the app's data through a **custom connector** (a remote MCP
server). See §10.

## 2. Architecture

```
Pixel: PWA (Cloudflare Pages, unchanged origin)
  IndexedDB (Dexie) ──sync (HTTPS, bearer token)──┐
                                                  ▼
               Worker "trainingsplan-api" (own workers.dev host)
                 /api/sync         app sync
                 /mcp              MCP server (Streamable HTTP)
                 /authorize, /oauth/*, /.well-known/*   OAuth 2.1 + login page
                 D1 database       app rows, drafts, passkeys
                 KV  OAUTH_KV      OAuth grants and tokens (hashed)
                                                  ▲
Claude app / claude.ai ──custom connector (OAuth)─┘
```

### 2.1 Why a separate Worker and not "move the app to Workers"

Cloudflare recommends Workers over Pages for new full-stack projects, and the MCP and
OAuth examples are all Workers. Moving the PWA itself would change its origin
(`trainingsplan-app-9gt.pages.dev` → a `workers.dev` or other host). IndexedDB is
bound to the origin, so the installed app on the phone would start empty. A separate
API Worker avoids that: the PWA, its URL, its preview deployments and `legacy-pages`
stay exactly as they are.

Consequences:

- The app calls the API cross-origin. Auth is a bearer token in the `Authorization`
  header, not a cookie (no third-party-cookie issues); the Worker sends CORS headers
  for the production Pages origin and the Pages preview origins.
- The app logs in the same way Claude does: it is a second OAuth client (public
  client, PKCE) of the Worker. One login page, one passkey, one token system.
- Pages preview builds must not touch production data: the API URL comes from a
  build variable (`VITE_API_URL`), set to the production Worker for production and to
  a preview Worker with its own D1 database for previews. Sync is off when unset.

## 3. Login (single user)

- Login page served by the Worker at `/authorize`, used by both clients.
- Preferred: **passkey** (WebAuthn) with `@simplewebauthn/server`; the passkey's
  relying party is the Worker's host. Stored in D1.
- First registration only with a one-time setup token (Worker secret
  `SETUP_TOKEN`). Afterwards `/setup` only accepts the recovery code, and a passkey
  registered with it replaces all earlier ones. Phone passkeys sync through the
  platform's password manager, so one passkey is enough for now; adding a second one
  while logged in can follow if needed.
- **Recovery code**: shown once at setup, stored hashed; the owner keeps it in a
  password manager. Without it, a lost phone means a lost login (the data stays in D1
  and in local backups).
- Passkeys work in workerd (stage 8: verified locally with a virtual authenticator in
  `worker/e2e/auth.spec.ts`), so the password fallback is not built.
- Login attempts rate-limited per IP.

## 4. Data on the server and sync

### 4.1 Storage (D1)

One generic table mirrors the Dexie tables, so the server does not duplicate the
schema:

```sql
CREATE TABLE rows (
  tbl        TEXT NOT NULL,     -- Dexie table name, e.g. 'sets'
  id         TEXT NOT NULL,
  data       TEXT,              -- JSON row, NULL when deleted
  updated_at TEXT NOT NULL,     -- client ISO timestamp of the change
  deleted    INTEGER NOT NULL DEFAULT 0,
  rev        INTEGER NOT NULL,  -- server change counter, for pulls
  PRIMARY KEY (tbl, id)
);
CREATE INDEX rows_rev ON rows(rev);
```

Plus tables for drafts (§5.3), passkeys and the change counter. Rows are validated
with the zod schemas from `src/model.ts` (the Worker imports shared code from `src/`).
`settings` syncs without `openRouterApiKey` / `openRouterModel` (device only).

### 4.2 Sync protocol

- **Dexie schema v4 (additive):** tables `outbox` (key `tbl:id`) and `syncMeta`.
  Dexie hooks on the synced tables record every create/update/delete in `outbox`
  inside the same transaction. Existing row shapes and the backup format do not
  change.
- **Push + pull in one call:** `POST /api/sync { since, changes: [{tbl, id, data |
  null, updatedAt}] }`. The server applies a change when `updatedAt` is not older than
  the stored one (last writer wins per row; one user, conflicts are rare), assigns
  `rev`, and returns all rows with `rev > since` plus the new cursor. Pushes are
  chunked (D1 and CPU limits, §8).
- **When:** on app start, after finishing a session, on regaining network, and every
  few minutes while open. Offline the outbox simply grows.
- **First sync:** the app asks for a backup export first, then pushes all rows. If the
  server already has data from another install, rows merge by id (same rule as the
  existing "Daten zusammenführen" import).
- Backup export/import stays local and always works (CLAUDE.md data safety rule).

## 5. Claude connector (MCP)

### 5.1 Server

- `createMcpHandler` from Cloudflare's `agents` package (stateless, Streamable HTTP,
  no Durable Object; `McpAgent` is deprecated) behind `@cloudflare/workers-oauth-provider`
  in the same Worker.
- OAuth: Dynamic Client Registration and Client ID Metadata Documents enabled; PKCE
  S256; redirect URI `https://claude.ai/api/mcp/auth_callback`; unauthenticated
  requests answer `401` with `WWW-Authenticate: Bearer resource_metadata=…`.
- Only the owner's user id gets tokens; every tool checks it.

### 5.2 Tools

Read tools return pre-aggregated data computed with the app's own code
(`calculations.ts` etc.), so Claude sees the same e1RM, PRs and plateau flags as the
app, and results stay well under the 150'000-character limit.

| Tool | Returns |
| ---- | ------- |
| `get_profile` | Athlete profile (§6) |
| `get_training_summary` | Per lift: current e1RM, tested maxes, trend, plateau flag; skills with current stage; active cycle and this week's plan; last sessions (date, title, exercises) |
| `get_exercise_history` | One exercise, last N weeks: best sets, volume, RPE (bounded) |
| `list_exercises` | Names, types, aliases, ids, to map names from screenshots |
| `list_drafts` | Open drafts and their state |
| `create_session_draft` | Draft of a session: `mode: 'planned' \| 'logged'`, date, title, exercises (id or new name + type), sets with reps / seconds / kg or % of 1RM, blocks (EMOM, AMRAP, For Time) |
| `propose_profile_update` | Draft of a profile change |

Write tools never change training data directly. Inputs are validated with zod;
for 1RM-tracked exercises Claude sends % or reps targets and the app computes kg
(SPEC §6.0). Unknown exercise names are kept as names; the app asks to map or create
them on accept.

### 5.3 Drafts in the app

- New synced table `drafts` (Dexie v4 or later, additive): `{id, kind: 'session' |
  'profile', payload, source: 'claude', createdAt, status: 'open' | 'accepted' |
  'rejected'}`.
- Übersicht shows "Entwürfe von Claude (n)". The draft screen shows the session like a
  cycle day preview; Übernehmen creates Session / SessionExercises / SetLogs (planned
  or done) or updates the profile; Verwerfen marks it rejected.

### 5.4 Screenshots and voice

Custom connectors cannot receive image files. Claude reads the screenshot in the
chat itself and calls `create_session_draft` with structured data. Voice: dictate
into the Claude app. Nothing needs to be built for either beyond the tools above.

## 6. Athlete profile

Local Dexie table `profile` (schema v3, single row, included in backup export and
sync). Only what the app cannot derive from the logs:

- goals: text, optional target date, priority
- can / cannot yet (free list, e.g. "Strict Pull-ups 12", "Muscle-up noch nicht")
- limitations and injuries
- equipment available
- schedule: days per week, minutes per session, preferred days
- free notes

Screen `/profile`, linked from Einstellungen. The profile is also added to the input
of every existing OpenRouter feature, so the in-app AI benefits too. Implemented in
stage 7; details in SPEC §2 and §4.8.

## 7. Stages

One stage = one branch + PR, merged before the next starts (as in ROADMAP.md).

| Stage | Content | Owner steps |
| ----- | ------- | ----------- |
| 7 | Athlete profile (local), part of the backup (older backups without it stay valid), profile in OpenRouter inputs | Fill in profile on the phone |
| 8 | Worker skeleton: wrangler config, D1 + KV, passkey login with setup token and recovery code, OAuth provider (DCR + CIMD), `/api/me`, health check, nightly purge (cron); worker e2e in CI. A preview Worker with its own D1 moves to stage 9, when there is data to protect | Create Cloudflare API token (§8.1) or click the resources in the dashboard; register the passkey with the setup token; store recovery code |
| 9 | Sync: Dexie v4 outbox, `/api/sync`, app login as OAuth client, sync status in Einstellungen, first-sync flow | Export backup, log in, run first sync, check data on a second browser |
| 10 | MCP read tools (`get_*`, `list_exercises`) | Add connector in claude.ai (§8.2), connect, ask Claude about own data on web and Android |
| 11 | Drafts: `create_session_draft`, `propose_profile_update`, `list_drafts`, draft inbox in the app | Send a workout screenshot in the Claude app, accept the draft in the app |

Each stage updates `docs/SPEC.md` (§1.4 "no backend", §8, §9 "cloud sync out of
scope" change with stage 9), `docs/BACKLOG.md` and README.

## 8. Setup the owner does once

### 8.1 Cloudflare

Either the owner creates an API token and stores it through the secure credential
form of a Claude Code session (never in chat, never in the repo); Claude then creates
D1, KV, secrets and applies migrations. Permissions (dashboard names; minimal set
inferred, not documented as a set): Account → Workers Scripts Edit, D1 Edit, Workers
KV Storage Edit, Account Settings Read; User → User Details Read, Memberships Read.
Or the owner clicks the same resources in the dashboard following the stage PR.

Deploys (decided in stage 8): `npm run worker:deploy` applies pending D1 migrations,
then deploys the Worker. Claude runs it from a Claude Code session with the owner's
token after a merge that changes `worker/`. Workers Builds can replace this later; its
token then needs D1 Edit for the migrations.

Free tier (per day unless noted): Workers 100'000 requests, 10 ms CPU per request;
D1 5 million rows read, 100'000 rows written, 500 MB per database; KV 100'000 reads,
1'000 writes. One user stays far below this, but the first full push and large
pushes are chunked to respect CPU time and the 50 queries per invocation.

If bot protection or WAF rules are enabled on the account, exempt `/mcp`, `/authorize`,
`/oauth/*` and `/.well-known/*`, or allow Anthropic's ranges `160.79.104.0/21` and
`153.61.208.0/20`.

### 8.2 claude.ai (Team)

Organization settings → Connectors → Add → Custom → Web: name, URL
`https://<worker host>/mcp`, OAuth (no static headers). The connector then appears
for all members as "custom"; each member must sign in themselves, and only the
owner's passkey passes the login. Auth settings cannot be changed later (remove and
add again). After connecting on the web it is available in the Android app.

## 9. Risks and open points

- **Passkeys on Workers:** `@simplewebauthn/server` lists Cloudflare Workers as
  compatible but not actively supported. It works in local workerd without
  `nodejs_compat` (stage 8). CPU time per verification on the free plan is checked
  after the first deploy (Workers observability).
- **CIMD metadata:** resolved in stage 8. The authorization server metadata lists
  `client_id_metadata_document_supported: true` and `"none"` among the token endpoint
  auth methods; DCR at `/oauth/register` stays enabled as a fallback.
- **Sync conflicts:** last writer wins per row; editing the same set on two devices
  while offline keeps the later edit. Acceptable for one user; drafts avoid conflicts
  with Claude's writes.
- **Privacy:** training data is stored at Cloudflare and, when asked in chat, sent to
  Claude within the sa_partners Team account. Other members see that a custom
  connector exists, but cannot sign in. No personal data in the repo; D1 ids in
  `wrangler.jsonc` are not secrets.
- **Account dependency:** if the Team account goes away, only the connector stops
  working; the app, the server and the local backups remain.
- **Preview data:** previews use a separate D1 with test data only; real data is
  tested after merge.

## 10. Sources (checked 28.11.2026)

- Claude connectors: adding on Team, per-user sign-in —
  <https://claude.com/docs/connectors/custom/add-unlisted>,
  <https://support.claude.com/en/articles/11175166>
- Connector auth (DCR, CIMD, callback, 401 rule, IP ranges) —
  <https://claude.com/docs/connectors/building/authentication>,
  <https://platform.claude.com/docs/en/api/ip-addresses>
- Transport, limits (150'000 characters, 240 s per tool call) —
  <https://claude.com/docs/connectors/building/index>,
  <https://claude.com/docs/connectors/building/troubleshooting>
- Connectors on mobile — <https://support.claude.com/en/articles/11176164>
- Subscription sign-ins in other apps not allowed (press reports; Anthropic's own
  page not found) —
  <https://winbuzzer.com/2026/02/19/anthropic-bans-claude-subscription-oauth-in-third-party-apps-xcxwbn/>
- Cloudflare: Workers for new projects, Pages migration —
  <https://developers.cloudflare.com/workers/static-assets/migration-guides/migrate-from-pages/>
- `createMcpHandler` —
  <https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/>,
  <https://developers.cloudflare.com/agents/model-context-protocol/protocol/authorization/>
- `workers-oauth-provider` — <https://github.com/cloudflare/workers-oauth-provider>
- Limits and pricing — <https://developers.cloudflare.com/d1/platform/limits/>,
  <https://developers.cloudflare.com/d1/platform/pricing/>,
  <https://developers.cloudflare.com/workers/platform/limits/>,
  <https://developers.cloudflare.com/kv/platform/pricing/>
- Builds token, previews —
  <https://developers.cloudflare.com/workers/ci-cd/builds/configuration/>,
  <https://developers.cloudflare.com/workers/previews/configuration/>
- `@simplewebauthn/server` — <https://github.com/MasterKale/SimpleWebAuthn>
