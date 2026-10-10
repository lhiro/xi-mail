# Outlook OAuth token runbook

This repo includes a reusable protocol runner for Outlook / Microsoft account
OAuth authorization. It is intended for authorized mailbox migration and avoids
browser/CDP state so the same flow can be re-run from CI or an ops shell.

## Files

- `scripts/outlook-oauth-tokens.mjs`: CLI entry point.
- `scripts/lib/outlook-oauth-client.mjs`: Microsoft login, recovery proof,
  consent, authorization-code exchange, and Graph `/me` verification.
- `scripts/lib/ximail-client.mjs`: Xi-Mail import/sync client and optional
  Xi-Mail recovery-code lookup.
- `scripts/lib/local-gmail-code-provider.mjs`: direct Gmail IMAP code lookup
  using app passwords, without Xi-Mail sync or D1 queries.
- `scripts/lib/outlook-oauth-run-guard.mjs`: persisted local stop state checked
  before any mailbox or provider request.
- `scripts/lib/http-cookie-client.mjs`: minimal cookie jar for protocol requests.
- `scripts/lib/env.mjs`: dotenv, account-list, and CLI option helpers.

## Account input

The account file uses the same migration format as the import helper:

```text
account@example.com----password
```

Blank lines and malformed lines are ignored. Output files that contain refresh
tokens are written under the selected `--out-dir`; keep that directory outside
source control.

## Prerequisites

1. A Xi-Mail admin/user environment file containing `XI_MAIL_URL` or
   `XI_MAIL_BASE_URL`, `XI_MAIL_LOGIN_EMAIL`, `XI_MAIL_LOGIN_PASSWORD`, and
   `XI_MAIL_ADMIN_TOKEN` when `--import` is used.
2. A Gmail app password for each recovery mailbox in an ignored local env file.
3. An IMAP-capable proxy if direct access to `imap.gmail.com:993` is unavailable.

The default local recovery file is the repo's ignored `.env.local` (mode `0600`):

```dotenv
GMAIL_RECOVERY_ACCOUNTS=recovery@example.com----app_password
GMAIL_IMAP_PROXIES=http://127.0.0.1:7890,socks5://127.0.0.1:12377
```

The provider tries proxies in order, searches INBOX and then Gmail All Mail,
and rejects messages older than the current authorization attempt. Use
`--recovery-env-file` to select a different local file.

## Dry run

### Pending inventory audit without provider login

`scripts/outlook-pending-audit.mjs` separates known per-account issues from
other pending connections. It does not call Microsoft, fetch recovery codes,
create tokens, import credentials, or clear the protocol runner's pause state.

Read the Xi-Mail connection inventory once to create a private local snapshot:

```bash
node scripts/outlook-pending-audit.mjs --refresh-snapshot
```

Later audits use only local files:

```bash
node scripts/outlook-pending-audit.mjs
```

The ignored `.outlook-oauth-run.local/pending-audit.json` has separate `review`
and `pending` lists. A single account issue does not terminate this read-only
audit. Accounts in `pending` are labelled `awaiting_authorization` and
`loginVerified=false`; this is not evidence of completed OAuth or usable tokens.
Connection snapshots and audit reports are written with mode `0600`; passwords,
codes, and tokens are excluded. An absent snapshot is an error rather than an
implicit network fetch.

### Protocol selection preview

```bash
node scripts/outlook-oauth-tokens.mjs \
  --file /path/to/outlook.txt \
  --status-file /tmp/previous-classifier.jsonl \
  --only-pending \
  --recovery-email recovery@example.com \
  --max 5 \
  --dry-run
```

The dry run only prints masked accounts and selection settings.

## Generate tokens

```bash
node scripts/outlook-oauth-tokens.mjs \
  --env-file /path/to/.env \
  --file /path/to/outlook.txt \
  --status-file /tmp/previous-classifier.jsonl \
  --only-pending \
  --recovery-email recovery@example.com \
  --out-dir /tmp/xi-mail-outlook-oauth-run \
  --max 20 \
  --max-failures 5 \
  --concurrency 1 \
  --wait-seconds 120 \
  --trace
```

Use `--concurrency 1` by default. Microsoft sends similar security-code emails
for different accounts, and serialized processing avoids code collisions.
The runner stops after five non-success statuses by default; use
`--max-failures 0` only for a supervised diagnostic run.

Microsoft `/Abuse` pages stop the batch immediately. Abuse and failure-limit
stops are persisted in the repo's ignored `.outlook-oauth-run.local/pause.json`
(mode `0600`). Later CLI invocations, including ones with another output
directory, exit with code `2` before making network requests while paused.
There is no automatic expiry: investigate the recorded problem and resolve
the provider's account requirements before resuming. A `/recover` page that
requires account recovery is reported as `account_recovery_required`, not as
a missing OTP form; the runner does not change passwords or submit authenticator
approvals.

For multiple configured recovery mailboxes, code lookup uses the mailbox
selected for the current account and matches the Microsoft message to that
account:

```bash
node scripts/outlook-oauth-tokens.mjs \
  --file /path/to/outlook.txt \
  --status-file /tmp/previous-classifier.jsonl \
  --recovery-emails recovery-a@gmail.com,recovery-b@gmail.com \
  --delay-seconds 90 \
  --failure-delay-seconds 300 \
  --max-failures 5
```

`--delay-seconds` spaces every account attempt. The failure cooldown applies
after Microsoft returns a send/verification error, which prevents immediately
retrying the same provider-side rate-limit window.

Direct Gmail IMAP is the default code source. It also accepts credentials from
`GMAIL_ACCOUNTS` or `GMAIL_ADDRESS` / `GMAIL_IMAP_PASSWORD`:

```bash
node scripts/outlook-oauth-tokens.mjs \
  --code-source local-imap \
  --recovery-emails macrooai@gmail.com,oaiproee@gmail.com,macrolin0612@gmail.com \
  --delay-seconds 90 \
  --failure-delay-seconds 300
```

Use `--proxy-files /path/proxy.txt` for a backup node. A backup proxy is only
selected after a transport failure such as timeout or unreachable host; a
Microsoft OTP rejection stays on cooldown because changing IPs does not turn a
provider rejection into a valid authorization. Exhausted transient attempts
are recorded as `deferred` and count toward the run's non-success limit too.

## Recommended pacing and regions

The current migration measurements show that bursty parallel attempts mostly
produce provider-side OTP send failures. Use one global dispatcher rather than
one dispatcher per region:

- start at most one account every 180 seconds;
- rotate five recovery mailboxes, giving each mailbox at least 15 minutes
  between sends;
- defer Microsoft send/verify rejections for at least six hours;
- keep the original region sticky for a login flow;
- fail over JP -> US -> CN only for transport errors, never for an OTP rejection.

Example regional backup pool:

```bash
--proxy-files /tmp/proxy-us.txt,/tmp/proxy-cn.txt,/tmp/proxy-jp.txt
```

Regional workers must not run concurrently against the same account backlog.
Multiple ports are availability lanes, not additional authorization throughput.

## Generate, import, and sync

```bash
node scripts/outlook-oauth-tokens.mjs \
  --env-file /path/to/.env \
  --file /path/to/outlook.txt \
  --recovery-email recovery@example.com \
  --out-dir /tmp/xi-mail-outlook-oauth-run \
  --max 20 \
  --import \
  --sync \
  --sync-top 10
```

The import payload is normalized as `provider=outlook`, `protocol=graph`, and
`authType=oauth2`, so future provider code can reuse the same connection model.

## Recovery-code matching

The local Gmail code provider intentionally filters by:

- configured Gmail account and selected IMAP mailbox;
- message subject `Microsoft account security code`;
- message timestamp after the protocol request starts;
- the masked account prefix contained in the Microsoft email body.

If Microsoft rejects a submitted code, the runner records
`verify_code_failed` and moves on instead of repeatedly submitting stale codes.
If Microsoft returns the AddProof page again after the recovery email is
submitted, the runner now falls forward into the newer
`/interrupt/credentialaction` ACMA flow and posts the email enrollment API
directly. If that API cannot send the one-time token, the runner records
`credential_email_send_failed`; this is a provider-side send failure and should
be investigated before continuing a large batch. If no credentialaction handoff
is available, the legacy fallback status remains `add_proof_not_accepted`.

## Outputs

- `results.jsonl`: masked per-account status.
- `tokens.jsonl`: refresh-token records; file mode is tightened to `0600`.
- `summary.json`: aggregate counts plus import/sync summaries when enabled.
- `trace.jsonl`: sanitized protocol trace when `--trace` is enabled.
