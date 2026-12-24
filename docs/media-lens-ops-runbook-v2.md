# Media Lens live URL — operator runbook (v2)

Status: **operational controls only**. Live URL remains **disabled by default** in the repository. One operator host, ml-jev, runs Jev-only live URL under owner authorization (§0). This document does not enable live URL, live pasted-text, GitHub Pages hosting of Media Lens, or a production-ready claim.

| Field | Value |
| --- | --- |
| Workstream | [Issue #118](https://github.com/Bthornton1994/Manipulation-score/issues/118) |
| Phase | Ops controls for Live URL v2 (kill switch, audit, rate limits, monitoring). Repository default flags stay off. |
| Architecture | `docs/media-lens-live-url-v2-architecture.md` §§16–20 |
| Canary drill packet | `docs/media-lens-canary-drill-v1.md` (Issue #118 E). Operator-run rehearsal docs only. Defaults remain OFF. |
| classifier.dev privacy | `docs/media-lens-classifier-dev-privacy.md` — **KEEP_EVALUATION_ONLY** (retrieved 2026-09-19 PT). Default-off. classifier.dev is unauthorized on every live path. |
| Public site | GitHub Pages remains Clarity-only. `docs/` and `media-lens/` stay off the Pages allowlist. |

Issue #118 is not complete when these controls exist. Independent security review, canary evidence, public-claim review, and explicit owner authorization are still required before any live enablement. The drill packet is **DRILL_PACKET_ONLY**: it does not authorize live enablement and does **not** grant `READY_FOR_CANARY`.

Dated note, 2026-09-25: the owner authorized Jev-only live URL enablement on ml-jev on 2026-09-21 PT (Issue #118 comment "Jev-only live URL activation"). §0 records that deployment. The paragraph above describes the gate as it stood before then. Issue #118 stays open.

---

## 0. Current operator deployment (ml-jev)

Recorded 2026-09-25 from Issue #118 records dated up to 2026-09-21 PT. This section is a record, not an authorization, and it changes no flag. The host was not reachable when this was written, so confirm current values with `/health` and the host before relying on them.

| Field | Last recorded value | Issue #118 record |
| --- | --- | --- |
| Host | `ml-jev.manipulationscore.com`: one cloud VM, systemd unit `media-lens-worker` on `127.0.0.1:8787`, Caddy in front. Provider resource identifiers are left out of this public document | "H1 host setup status", "H1 final production-host verification packet" |
| Public routes | `/media-lens/` UI (three files plus shared assets), `/health`, `/analyze`. Everything else 404 | "Frontend deploy evidence" (`FRONTEND_DEPLOY_OK`) |
| Activation | Owner-authorized Jev-only live URL, 2026-09-21 PT | "Jev-only live URL activation" |
| Worker flags | `MEDIA_LENS_MODE=live`, `MEDIA_LENS_ENABLE_LIVE=true`, `MEDIA_LENS_ENABLE_LIVE_URL=true`, classifier.dev off, live pasted text off (`live_pasted_text_disabled` confirmed), Jev shadow flags off | "Jev-only live URL activation" |
| URL allowlist | `en.wikipedia.org` (last recorded) | "Jev-only live URL activation" |
| ESTIMATED TypeSafe budget | warn $20, hard stop $30 | "Ops blanks filled", owner waiver |
| Email budget alerts | **WAIVED** by the owner (`WAIVE_EMAIL_ALERT_DELIVERY`). Outbound SMTP from the host timed out. There is no email monitoring. `/health` still shows `alert.credentialConfigured: true` because a credential file is installed | "Final host preflight", "Owner waiver: `WAIVE_EMAIL_ALERT_DELIVERY`" |
| Newsjack artifacts | Not set and not approved, as far as the records show | none |
| Incident owner | Repository owner | "Ops blanks filled", Independent QA PASS |
| Deputy | None (single owner) | "Ops blanks filled" |
| Key rotation | Every 90 days plus emergency rotation; rotation owner: repository owner | "Owner dispositions recorded" |
| Access log | The host Caddy site keeps an access log (request metadata, not request bodies). It is set in the host's web server configuration, which is not in this repository; the repository Caddyfile has no `log` directive. Retention is not yet documented | "Frontend deploy evidence" (`FRONTEND_DEPLOY_OK`) |
| Rollback references | A pre-canary host snapshot and a `worker.env` backup with fixture flags exist. Their identifiers and paths are left out of this public document | "H1 final production-host verification packet", "Jev-only live URL activation" |

Still not authorized on ml-jev: classifier.dev on any live path, live pasted text, Newsjack or any other news provider, and any accuracy, general-availability, or production-readiness claim. Release deploys follow `docs/media-lens-frontend-deployment.md`; the 2026-09 release changes worker code and needs a worker restart. Public disclosure of this preview: `privacy.html` (Media Lens live URL analysis) and `limitations.html`.

---

## 1. Default posture

Repository and CI defaults:

| Variable | Default | Notes |
| --- | --- | --- |
| `MEDIA_LENS_MODE` | `fixture` | Only `live` if the exact value `live` |
| `MEDIA_LENS_ENABLE_LIVE` | unset / false | Exact string `true` required to *start* live mode |
| `MEDIA_LENS_ENABLE_LIVE_URL` | unset / false | Exact string `true` required **in addition** before `mode: "url"` may fetch |
| `MEDIA_LENS_ENABLE_CLASSIFIER_DEV` | unset / false | Exact string `true` required before the evaluation-only classifier.dev adapter may make outbound calls. Default-off. Not a second independent model |
| `MEDIA_LENS_CLASSIFIER_DEV_TIER` | `fast` | Unset/empty → `fast`. Smart escalation requires exact `MEDIA_LENS_CLASSIFIER_DEV_TIER=smart`. `SMART` / `Smart` do not select smart |
| `MEDIA_LENS_KILL_SWITCH` | unset / false | Exact string `true` only (same rule as the ENABLE flags). Forces live URL, live Jev, isolated pin verification, and classifier.dev off |
| `MEDIA_LENS_KILL_SWITCH_FILE` | unset | If set and the path exists, same as kill switch. Missing file does not assert. Permission/IO/`stat` errors fail-closed as asserted |
| `MEDIA_LENS_URL_ALLOWLIST` | empty | Empty means public-address policy only. Canary should set exact hostnames. When set, every redirect hop is re-checked before pin/connect; off-list hops are `live_url_not_allowlisted` |

Misspellings and `TRUE` / `1` / `yes` do not enable anything. They also do not assert the kill switch; use exact `true` or `touch` the kill file.

`/health` reports configured `liveEnabled` / `liveUrlEnabled` plus `killSwitch` (current assertion) and `classifierDev.effectiveEnabled`. If `killSwitch` is true, live URL fetch, live Jev, isolated pin verification, and classifier.dev do not run, even when the enable flags or `MEDIA_LENS_JEV_VERIFY=true` are set.

---

## 2. Staging / canary / production configs

These are operator-run worker configs. They are not GitHub Pages settings. Do not put API keys in git, tickets, or chat. Full rehearsal steps, hop-scoped allowlist checks, kill-file expectations, rollback, and the evidence template (commit SHA, flags used, allowlist, HTTP statuses, timestamps; no secrets) live in `docs/media-lens-canary-drill-v1.md`. That packet is not production-ready and does not authorize turning these flags on.

### Staging (isolated operator machine)

Purpose: exercise live Jev against a mock or a non-production key, **without** article fetch.

```
MEDIA_LENS_MODE=live
MEDIA_LENS_ENABLE_LIVE=true
# MEDIA_LENS_ENABLE_LIVE_URL remains unset
MEDIA_LENS_TYPESAFE_API_KEY=<from a secret store, never git>
MEDIA_LENS_TYPESAFE_BASE_URL=https://api.typesafe.ai   # or a documented mock
# Live Jev uses connect-time IP pinning and does not follow redirects.
# Not production-ready.
MEDIA_LENS_HOST=127.0.0.1
MEDIA_LENS_PORT=8787
MEDIA_LENS_KILL_SWITCH_FILE=/var/lib/media-lens/KILL
MEDIA_LENS_MAX_ANALYSES_PER_MINUTE=5
```

Expected: fixture and live pasted-text stay rejected for paste; `mode: "url"` returns `400 live_url_disabled`. No DNS for user URLs.

### Canary (owner-operated, tiny, not a public product surface)

Purpose: safety/ops rehearsal. Success is “kill switch and SSRF policy work,” not accuracy.

```
MEDIA_LENS_MODE=live
MEDIA_LENS_ENABLE_LIVE=true
MEDIA_LENS_ENABLE_LIVE_URL=true
MEDIA_LENS_TYPESAFE_API_KEY=<secret store>
MEDIA_LENS_HOST=127.0.0.1
MEDIA_LENS_URL_ALLOWLIST=example.com,www.example.com
MEDIA_LENS_KILL_SWITCH_FILE=/var/lib/media-lens/KILL
MEDIA_LENS_MAX_ANALYSES_PER_MINUTE=5
MEDIA_LENS_MAX_LIVE_URL_PER_MINUTE=5
MEDIA_LENS_MAX_LIVE_URL_PER_HOST_PER_MINUTE=2
MEDIA_LENS_MAX_CONCURRENT_LIVE_URL=1
```

Canary abort: pinning test failure, adversarial fixture failure, `model_match` false on the pinned Jev id, Pages allowlist drift, or any suspected SSRF. Production live URL is already off, so a canary abort is not a production incident. (Historical, written before 2026-09-21. ml-jev now serves live URL, so the same failure there is a production incident: assert the kill switch first.)

This runbook does **not** authorize turning these flags on in any shared environment.

### Production Clarity site (manipulationscore.com)

The public site must keep Media Lens off Pages. Worker flags stay at repository defaults:

```
MEDIA_LENS_MODE=fixture
# MEDIA_LENS_ENABLE_LIVE unset
# MEDIA_LENS_ENABLE_LIVE_URL unset
# no TypeSafe key in the Pages environment
```

A production live-URL worker is **not authorized** by Issue #118 until every acceptance gate is evidenced and an owner explicitly enables it. If that ever happens, it would still be an operator-run loopback worker, not the Pages artifact, and defaults in this repository should remain off unless the owner changes them in a dedicated enablement PR.

Dated note, 2026-09-25: the paragraph above is historical. The owner explicitly enabled the Jev-only worker on ml-jev on 2026-09-21 PT (§0). It is an operator-run loopback worker behind Caddy, not the Pages artifact, and repository defaults remain off.

---

## 3. Rate limits

Per worker process, fixed one-minute windows (except concurrency, which is in-flight):

| Limit | Default | Env override | When checked |
| --- | --- | --- | --- |
| Analyses / minute | 5 | `MEDIA_LENS_MAX_ANALYSES_PER_MINUTE` | Before the `/analyze` body is read |
| Live URL attempts / minute | 5 | `MEDIA_LENS_MAX_LIVE_URL_PER_MINUTE` | After JSON parse, on `mode: "url"` |
| Live URL attempts / host / minute | 2 | `MEDIA_LENS_MAX_LIVE_URL_PER_HOST_PER_MINUTE` | After JSON parse, on `mode: "url"` |
| Concurrent live URL fetches | 1 | `MEDIA_LENS_MAX_CONCURRENT_LIVE_URL` | After JSON parse, on `mode: "url"` |

Only the analyses/minute limiter runs before the body is read. Live-URL, per-host, and concurrent limiters need `payload.mode` and the URL, so they run after JSON parse.

Host budget keys on the exact hostname and a registrable-domain approximation (not the full Public Suffix List). Concurrent fetch is also serialized inside `safe-fetch.js`. Exhaustion returns `429 rate_limited`. Setting a live-URL max to `0` rejects all live URL attempts (an extra local brake, not a substitute for the kill switch). A rejected live-URL request does not use the live-URL or per-host limits, but every `/analyze` request uses the analyses limit, even when it is then rejected. With both at their default of 5, repeated requests to one busy host can still use up the analyses limit for the window.

The analyses, live-URL and concurrency values must be plain whole numbers. Quotes, comments, signs, decimals or out-of-range values in these variables stop the worker at startup instead of falling back to the default.

Other existing caps: 512 KiB request body, 60k prepared chars, 200 spans, 160 Jev calls/analysis, 8s Jev call, 15s analysis, 8s URL fetch (one budget for the whole redirect chain, not per hop), 3s connect per hop, 8 KiB response headers, 2 MiB URL bytes (wire and decoded), 3 redirects. Omitted limits fall back to these defaults; none can be unset to unbounded. Live URL oversized input uses the exact abstention copy: “This public page is too long for Media Lens live analysis. No manipulation analysis or score was generated. Try a shorter public article.” Oversized bodies are `413` unless the analyze rate limit already fired (`429` wins).

### Article preparation (Trafilatura)

Live URL fetch returns HTML to `prepare.js`, which calls pinned local Trafilatura 2.2.0 through `media-lens/worker/trafilatura-extract.js`. The Python child receives markup only; it does not fetch the article URL. Install and version pins: `media-lens/worker/trafilatura/DEPS.md`. Release preflight: `docs/media-lens-frontend-deployment.md` §Before step 3.

| Requirement | Value | Notes |
| --- | --- | --- |
| Python | 3.12 or newer on the worker `PATH` | Older interpreters fail before spawn (`python_version`) |
| Packages | Trafilatura 2.2.0, py3langid 0.4.0 | Installed by `media-lens/worker/trafilatura/install.sh <venv>` |
| Extraction timeout | 15 s | Per child; timed-out children are killed |
| Concurrent extractions | 2 | Process-local gate; a third waits or returns `busy` |
| Stdin cap | 3 MiB | HTML passed to the extractor |
| Stdout cap | 8 MiB | Oversize output returns `output_limit` |

Common operator symptoms:

| Symptom | Likely cause | Action |
| --- | --- | --- |
| Every URL analysis abstains with “Article extraction failed…” and `engine.preparation.extractor_version` is `null` | Virtualenv missing from unit `PATH`, or `python3` older than 3.12 | Install the venv, add its `bin` to the systemd unit `PATH`, restart the worker; confirm with the step-3 command in `docs/media-lens-frontend-deployment.md` |
| Same abstention after a deploy that only updated JS | Host never had the venv | Run `install.sh`, record the host change on Issue #118, restart |
| Occasional `busy` under burst load | Two extractions already running | Expected; retry. Lower traffic or raise concurrency only after measuring worker memory |
| “The article body could not be extracted…” (`empty`) | Page has no extractable main text (paywall shell, non-HTML body, JS-only content) | Operational, not a host misconfig; do not bypass with cookies or mirrors |
| “The page could not be parsed…” (`parse_failed`) | Malformed HTML or extractor exception | Inspect redacted audit lines; if persistent on one host only, verify the venv pin matches `requirements.txt` |

Extraction failures abstain before any Jev call, so they do not increment the TypeSafe budget.

### Jev call cap and analysis timeout

| Control | Default | Env override | Effect |
| --- | --- | --- | --- |
| Jev calls / analysis | 160 | `MEDIA_LENS_MAX_JEV_CALLS_PER_ANALYSIS` | Live Jev fail-closes to a controlled abstention graph when the span budget would exceed the cap |
| Whole analysis timeout | 15s | `MEDIA_LENS_PER_ANALYSIS_TIMEOUT_MS` | Aborts in-flight Jev requests and retries via the shared pipeline `AbortController`; newsjack and downstream adapters do not run after the fail-closed timeout response |

### TypeSafe ESTIMATED monthly budget (Jev only)

Figures are **ESTIMATED** planning math unless the operator has verified provider billing separately. The worker records call counts and ESTIMATED token inputs only; it never stores article or span text in budget records.

| Control | Default | Env override | Effect |
| --- | --- | --- | --- |
| ESTIMATED USD / call | 0.002 | `MEDIA_LENS_TYPESAFE_ESTIMATED_USD_PER_CALL` | Multiplier for in-process monthly tracking |
| ESTIMATED tokens / call | 1500 | `MEDIA_LENS_TYPESAFE_ESTIMATED_TOKENS_PER_CALL` | Recorded alongside calls; not article text |
| Warn threshold | $20 | `MEDIA_LENS_TYPESAFE_BUDGET_WARN_USD` | Sends a budget warn alert once per UTC month when crossed |
| Hard stop | $30 | `MEDIA_LENS_TYPESAFE_BUDGET_STOP_USD` | Live Jev fail-closes before new calls when the ESTIMATED month total would exceed the stop |

**Durable counter file (not LoadCredential):** default `/var/lib/media-lens/typesafe-budget.json`, override with `MEDIA_LENS_TYPESAFE_BUDGET_FILE`. Updates use an exclusive lock file (`typesafe-budget.json.lock`, mode `0600`) plus atomic tmp/rename writes so concurrent worker processes cannot lose increments. The worker creates the parent directory if needed and writes atomically with mode `0600`. Store only `month`, `calls`, `estimatedTokens`, `warnEmitted`, a schema `version`, and, while calls are open, `inFlightCalls` and `carriedCalls`. No article text, URLs, or credentials. Owner: the same unprivileged user running the worker (recommended). Survives process restart within the same UTC month; rolls forward automatically on month change.

Failure behavior (PR #149 and the release-review fixes that followed it): if the file exists but cannot be read or fails the schema check, or if a durable write of the record fails for any reason (the lock cannot be created, the lock wait times out after about 7.6 s, the directory is not writable, or the disk is full), live Jev fails closed before any provider call with "The TypeSafe ESTIMATED budget record could not be read or updated, so no live Jev analysis was performed." After a failed write the worker marks the budget unavailable, so every later live analysis abstains until an operator repairs the record and restarts it. If the failed write was the reservation, no provider call was made; if it was the settlement, the file keeps the full reservation, so it is high rather than short. The worker also stops live Jev, without rewriting the file, when the file disappears while it runs or is replaced by an older copy with fewer finished calls or without that worker's own open calls. A copy missing only another worker's open calls is not detected. Calls made after a restored copy are not in it, and a restarted worker trusts the file it finds, so follow the recovery steps in `docs/media-lens-frontend-deployment.md` before a restart. A file that is missing at startup starts the month at zero. A stale `typesafe-budget.json.lock` makes the next budget write spin for about 7.6 s (200 attempts) with the event loop blocked, then fail, which stops live Jev as above. A systemd sandbox (`ProtectSystem=`, `ReadOnlyPaths=`, `ReadWritePaths=`) can make the budget directory read-only for the worker even when a shell `test -w` passes, so check writability as the unit sees it. Pre-deploy checks for all of this: `docs/media-lens-frontend-deployment.md`.

What is counted: `calls` counts HTTP attempts, retries included, because each may be billed. Before calling Jev, an analysis reserves up to 4 attempts per span, as many as fit under the stop (up to 640 calls at the 160-call cap), and returns the unused part when it settles. The count therefore rises and falls while analyses run, and the warn alert can fire on calls that are only reserved. The `analyze_complete` audit field `jev_calls` counts spans sent, not attempts. The optional narrow shadow provider keeps its own in-process ledger and is not covered by this stop.

Timeout accounting (PR #145): when the 15 s analysis timeout fires, Jev calls the adapter has reported by then, or within a 500 ms grace, are kept in the abstention graph and added to this record. If the adapter has not reported by then, the graph and the `analyze_complete` audit line record the call count as `null` (unknown), and this record is charged the full reservation.

### Alert delivery (budget warn)

Recipient: `bthornton9415@gmail.com`. Credential path: systemd `LoadCredential=media-lens-alert` → `${CREDENTIALS_DIRECTORY}/media-lens-alert`, or explicit `MEDIA_LENS_ALERT_CREDENTIAL_FILE`. Never commit credentials to git, `worker.env`, or logs.

Supported credential file contents (choose one; never log the file contents):

| Shape | Example (placeholders only) |
| --- | --- |
| Raw SMTP URL | `smtp://SMTP_USER:SMTP_PASS@mail.example.test:587` |
| Raw SMTPS URL | `smtps://SMTP_USER:SMTP_PASS@mail.example.test:465` |
| JSON SMTP | `{"type":"smtp","url":"smtp://SMTP_USER:SMTP_PASS@mail.example.test:587"}` |
| JSON webhook | `{"type":"webhook","url":"https://hooks.example.test/media-lens-alert"}` |
| Raw HTTPS webhook | `https://hooks.example.test/media-lens-alert` |

SMTP delivery uses authenticated SMTP (`AUTH LOGIN`) only after TLS: `smtp://` requires STARTTLS on port 587 (plaintext AUTH is rejected when STARTTLS is missing); prefer `smtps://` on port 465 for implicit TLS. Webhook delivery accepts **https:// only** and POSTs JSON `{ to, subject, text }` to the configured URL.

Until a valid credential is injected on the host, real alert delivery remains **`BLOCKED_ALERT_TRANSPORT`**. CI uses mock transport only. Optional real delivery integration test runs only when `MEDIA_LENS_ALERT_DELIVERY_TEST=true` and a credential file is readable.

On ml-jev, email alert delivery is **WAIVED** by the owner (§0). Do not claim that email monitoring exists there. The hard stop still applies.

---

## 4. Kill switch

Two equivalent controls, re-checked on each `/analyze` (and kill-file `stat` each time). Isolated pin verification uses the same assertion before any TypeSafe call:

1. `MEDIA_LENS_KILL_SWITCH=true` — the exact string `true` only, same rule as `MEDIA_LENS_ENABLE_LIVE`, `MEDIA_LENS_ENABLE_LIVE_URL`, and `MEDIA_LENS_ENABLE_CLASSIFIER_DEV`. `TRUE`, `1`, and `yes` do not assert the kill switch.
2. `touch` the path in `MEDIA_LENS_KILL_SWITCH_FILE` (existence, not file contents). Permission, IO, and other non-`ENOENT` `stat` errors on that path fail-closed (treat as asserted). Only a missing path (`ENOENT`) is not a kill. `existsSync` is not used: Node reports permission failures as missing, which would fail open.

The kill switch stops every external Jev-capable path, including isolated pin verification and classifier.dev:

- Live URL fetch does not run (no DNS, no connect).
- Live Jev does not run.
- classifier.dev does not run (zero `POST /v1/classify`, even if `MEDIA_LENS_ENABLE_CLASSIFIER_DEV=true`).
- Isolated pin verification (`scripts/jev-pin-verify.js`) fail-closes immediately with reason `verify_kill_switch`, exit nonzero, and zero network calls. It does not invoke the TypeSafe adapter. This applies even when `MEDIA_LENS_JEV_VERIFY=true` and a key are set.
- If `MEDIA_LENS_MODE=live`, `/analyze` returns `503 live_killed` (before the body is read).
- Fixture `mode: "fixture"` continues to serve local examples.
- Fixture `mode: "url"` is `400 URL_MODE_REQUIRES_LIVE` even when the kill switch is on. The kill check runs after that gate.
- With the kill switch off, a live-mode worker rejects `mode: "fixture"` with `400 live_fixture_disabled` (PR #146). Fixture examples need a fixture-mode worker.

`/health` remains up so operators can confirm `killSwitch: true` without secrets.

---

## 5. Rollback

No history rewrite. Do not rebase or force-push PR #117 / `9cca564`.

1. Assert the kill switch (`MEDIA_LENS_KILL_SWITCH=true` or `touch` the kill file). Confirm live `/analyze` is `503` or fixture-only, that `scripts/jev-pin-verify.js` exits nonzero with `verify_kill_switch`, and that classifier.dev makes zero outbound calls.
2. Unset `MEDIA_LENS_ENABLE_CLASSIFIER_DEV` to disable classifier.dev **without** touching Jev fixture mode. Unset `MEDIA_LENS_ENABLE_LIVE_URL` and/or `MEDIA_LENS_ENABLE_LIVE` to stop live Jev/URL. Restart the worker.
3. Forward-fix or `git revert` the implementation PR on `main`.
4. Rotate `MEDIA_LENS_TYPESAFE_API_KEY` if logs or a proxy might have seen it.
5. If a mistaken Pages allowlist change published `media-lens/` or `docs/`, revert `scripts/build-pages-site.js` and redeploy. Treat that as an incident even if the worker was not hosted there.

---

## 6. Incident response

Do not paste article bodies, span text, URLs with userinfo, or API keys into tickets.

Ownership below is copied from the Issue #118 ops-blanks record (2026-09-21 PT, Independent QA PASS). Do not invent names. Change these rows only from a newer Issue #118 record.

| Role | Status |
| --- | --- |
| Incident owner | Repository owner (Issue #118 ops-blanks record) |
| Deputy | None, single owner (Issue #118 ops-blanks record) |
| Alert channel | Email was recorded, then WAIVED by the owner on 2026-09-21 PT. No email monitoring |

| Class | Immediate action |
| --- | --- |
| Suspected SSRF (metadata/LAN reached) | Kill switch; keep redacted audit lines; do not paste bodies |
| Key leak | Rotate key; kill live; scan git history for the value (should be none) |
| Schema-invalid graphs reaching clients | Pipeline already validate-or-abstains; if bypassed, kill live Jev |
| Abuse (bulk scoring people) | Rate limit / bind localhost; acceptable-use enforcement is human |
| TypeSafe outage | Jev `unavailable` abstention; worker can still serve fixture |
| Article extraction failures on every URL (`engine.preparation.extractor_version: null` or `extraction_status` not `ok`) | Check Python 3.12+ and the Trafilatura venv on the worker `PATH` (§3 Article preparation); restart after repair. Not a Jev or budget issue |
| Unreadable, invalid, or unwritable budget record | Live Jev already fails closed with its own copy, including after a failed write. Fix the file's or directory's permissions (as the unit's sandbox sees them), free disk space, or remove a stale lock while the worker is stopped. Do not lower counts. Record it on Issue #118 with the `jev_calls` of the analysis whose write failed, then restart the worker |

Public communications must not claim that Media Lens “detected an attack” against a named outlet or person. Stick to operational facts (HTTP status, error code, commit SHA).

See architecture §20 for the same rollback and incident classes.

---

## 7. Audit events (JSON lines, redacted)

The worker writes one JSON object per event to stderr (tests may capture a sink). Unknown fields, credentialed URLs, `sk-` values, and `Bearer` tokens are dropped.

| `event` | When |
| --- | --- |
| `live_url_blocked` | URL fetch refused (`live_url_disabled`, allowlist miss including redirect hops, URL mode without live) |
| `ssrf_block` | Policy denial (`BLOCKED_HOST`, `BAD_SCHEME`, `BAD_URL`, `REDIRECT_DOWNGRADE`, `PIN_MISMATCH`) |
| `kill_switch` | Kill switch asserted on a live-mode `/analyze` (`503 live_killed`). Fixture `mode: "url"` is `live_url_blocked` / `URL_MODE_REQUIRES_LIVE` first, not `kill_switch` |
| `rate_limit` | Analyze, live-URL, per-host, or concurrent budget exhausted |
| `analyze_complete` | Response about to be sent (latency and counts only) |
| `classifier_dev_cascade` | Evaluation-only cascade ran (counts, model id, circuit state; never span text) |

The complete field list is `ALLOWED_KEYS` in `media-lens/worker/audit.js`; any other field is dropped: `ts`, `event`, `mode`, `input_mode`, `error`, `reason`, `scheme`, `host_key`, `host_kind`, `pinned_family`, `duration_ms`, `byte_length`, `hop_count`, `jev_calls`, `jev_failures`, `model_match`, `kill_switch`, `limiter`, `live_enabled`, `live_url_enabled`, `status`, `retries`, `abstention_reason`, `abstention_count`, `allowlist_configured`, `classifier_dev_enabled`, `cdev_calls`, `cdev_classifications`, `cdev_status`, `cdev_model`, `escalated_span_count`, `circuit_open`, `span_id`, `escalate_reason`, `disposition`, `calibrated`, `jev_choice`, `jev_confidence`, `cdev_label`, `cdev_confidence`, `cdev_reason`, `taxonomy_version`, `policy_version`.

`server.js` currently emits a subset of these: `ts`, `event`, `mode`, `input_mode`, `error`, `limiter`, `kill_switch`, `live_enabled`, `live_url_enabled`, `allowlist_configured`, `status`, `duration_ms`, `jev_calls`, `jev_failures`, `model_match`, `abstention_reason`, `abstention_count`, the classifier.dev counters and state (`classifier_dev_enabled`, `cdev_calls`, `cdev_classifications`, `escalated_span_count`, `circuit_open`, and on `classifier_dev_cascade` also `cdev_model`, `cdev_status`, `taxonomy_version`, `policy_version`), and for refused or rate-limited URLs `scheme`, `host_kind` (`dns`, `ip_literal`, `unparseable`, or `missing`), and `host_key` (registrable DNS name only, never an IP literal or userinfo). `/health` has no `secrets` object and no bearer strings.

Requests rejected before these gates write no audit line: `consent_required`, `live_pasted_text_disabled`, `live_fixture_disabled`, invalid JSON, and oversized bodies. Audit lines never carry the client IP address, the full URL, the path or query, or article or span text. Under systemd they land in the journal (`journalctl -u media-lens-worker`); journal retention is set on the host and is not documented here. The host Caddy access log is separate and records request metadata, not request bodies. It is set in the host's web server configuration, which is not in this repository, and its retention is not yet documented.

---

## 8. Monitoring metrics

Scrape audit lines and `influence-graph.v1` `engine` / `abstentions` on operator machines. These are operational counters, not accuracy.

| Metric | Source | Notes |
| --- | --- | --- |
| Latency | `analyze_complete.duration_ms` | Worker time, not user-perceived accuracy |
| Failures | HTTP 4xx/5xx; `analyze_complete` absent after `rate_limit` / `kill_switch` | Include `503 live_killed` |
| Retries | Jev adapter: up to 4 attempts, exponential backoff, abort on analysis timeout | Not a first-class audit counter yet; use `jev_failures` and `elapsed_ms` |
| Abstentions | `analyze_complete.abstention_count`; graph `abstentions[].reason` | `engine_unavailable`, `insufficient_text`, `oversized_input`, … |
| Provider errors | `engine.jev.failures`, `model_match: false` | Typed Jev only; not a quality study |
| SSRF blocks | `ssrf_block` count | Should stay non-zero in tests; a production canary spike is an incident |

Also watch: live-URL 429s (`limiter: live_url` / `live_url_host` / `live_url_concurrent`), allowlist blocks, and Pages deploys that might copy `media-lens/` (CI must keep using `scripts/build-pages-site.js`).

---

## 9. What this does not do

- It does not set `MEDIA_LENS_ENABLE_LIVE`, `MEDIA_LENS_ENABLE_LIVE_URL`, or `MEDIA_LENS_ENABLE_CLASSIFIER_DEV` true by default.
- It does not host Media Lens on GitHub Pages.
- It does not enable live pasted-text.
- It does not claim production readiness, real-world accuracy, or that Issue #118 is done.
- It does not replace independent security review or owner authorization.
- It does not treat classifier.dev as a second independent model or as production-ready.

---

## 10. classifier.dev (evaluation-only, independently disableable)

Privacy SoT: `docs/media-lens-classifier-dev-privacy.md`. Recommendation **KEEP_EVALUATION_ONLY** (retrieved 2026-09-19 PT). A public “stores no request text” claim is insufficient alone for production. Eval scaffold: `docs/media-lens-classifier-dev-eval.md`.

Default-off. Versioned path only: `POST /v1/classify`. Browser pages must not call classifier.dev. Prefer default tier `fast`. Do not enable `smart` on any live path until contracts close the TypeSafe / OpenRouter / ultimate-model chain. This section does not close Issue #118.

| Control | Default | Effect |
| --- | --- | --- |
| `MEDIA_LENS_ENABLE_CLASSIFIER_DEV` | unset / false | Exact `true` required for any outbound classify call |
| `MEDIA_LENS_CLASSIFIER_DEV_BASE_URL` | `https://classifier.dev` | Exact production origin `https://classifier.dev` and path `POST /v1/classify`. Other hosts fail closed before connect. Tests may use loopback HTTP. Credentials in the URL are rejected. Redirects are not followed. Outbound HTTPS uses connect-time IP pinning |
| `MEDIA_LENS_CLASSIFIER_DEV_TIER` | `fast` | Unset/empty → `fast`. Smart escalation requires the exact string `smart` (same exact-match rule as ENABLE flags). Eval harness may record smart separately |
| `MEDIA_LENS_CLASSIFIER_DEV_TIMEOUT_MS` | 12000 | AbortController timeout; timeouts are not retried |
| `MEDIA_LENS_CLASSIFIER_DEV_MAX_BATCH` | 8 | Local cap below the documented 1000-input ceiling |
| `MEDIA_LENS_CLASSIFIER_DEV_MAX_DAILY_CLASSIFICATIONS` | 200 | In-process budget; exhaustion is explicit `daily_budget`, not an unmarked other model |
| `MEDIA_LENS_CLASSIFIER_DEV_MIN_CONFIDENCE_FOR_ESCALATION` | 0.7 | Jev confidence below this can escalate |
| Circuit breaker | 3 consecutive 502/timeout-class failures | Further spans are `circuit_open` with zero additional calls until reset |
| Kill switch | off | Zero classifier.dev calls, including when the enable flag is true |

Retries: HTTP **429** and **selected 502** codes only (`typesafe`, `typesafe_NNN`, `openrouter_NNN`, `chain_exhausted`, `timeout`, `batch_unavailable`, `upstream_other`), honoring `Retry-After` with exponential backoff capped at 5s. HTTP 3xx is **not** followed (`redirect: manual` plus connect-time pin); off-allowlist `Location` is fail-closed. Malformed bodies fail closed. Unavailable escalation is explicit review/unavailable; Jev is never silently replaced.

`agree_calibrated` requires the reported provider model id to be on the evaluation allowlist (`jev-1.13.0` only). `mixed`, `jev-latest`, unmarked reasoning models, and any other id become review, not calibrated agreement. The reported name is still stored as redacted `cdev_model`.

To disable classifier.dev without touching Jev:

```
unset MEDIA_LENS_ENABLE_CLASSIFIER_DEV
# or
MEDIA_LENS_KILL_SWITCH=true
```

Restart the worker. Confirm `/health` shows `classifierDev.effectiveEnabled: false` and that a mock or probe records zero network calls. This is not a production-ready path.

---

## 11. Canary + kill-switch drill packet (Issue #118 E)

Packet: `docs/media-lens-canary-drill-v1.md`. Status: **DRILL_PACKET_ONLY**.

Use that file when an owner authorizes an isolated rehearsal. It covers:

- Staging / canary flag set documented as operator-run; repository defaults remain OFF
- Allowlist hosts, hop-scoped after remediation A (`live_url_not_allowlisted` on off-list hops)
- Kill-file `touch` → expect `503 live_killed` on live `/analyze`, `verify_kill_switch` on pin-verify, **zero provider calls**
- Rollback steps (this runbook §5)
- Evidence capture template: commit SHA, flags used, allowlist, HTTP statuses, timestamps (no secrets)
- Explicit not-production-ready language; does not grant `READY_FOR_CANARY`

This section does not enable canary or live mode. It does not close Issue #118.

