#!/usr/bin/env node

import { appendFile, chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	hasFlag,
	loadDotenv,
	maskEmail,
	numberOption,
	optionValue,
	parseAccountList,
} from './lib/env.mjs';
import { OutlookProtocolOAuthClient } from './lib/outlook-oauth-client.mjs';
import { createXiMailClientFromEnv, createXiMailCodeProvider } from './lib/ximail-client.mjs';
import { createLocalGmailCodeProvider, hasLocalGmailCredentials } from './lib/local-gmail-code-provider.mjs';
import { assertRunNotPaused, pauseRun, RunPausedError } from './lib/outlook-oauth-run-guard.mjs';

function usage() {
	return `Usage:
  node scripts/outlook-oauth-tokens.mjs --file /path/outlook.txt --recovery-email name@gmail.com [options]

Options:
  --env-file <path>       dotenv with XI_MAIL_* values (default: codex-team-oauth .env)
  --recovery-env-file <path> local Gmail credentials and proxies (default: repo .env.local)
  --out-dir <path>        output directory (default: /tmp/xi-mail-outlook-oauth-run)
  --status-file <path>    JSONL result file to select indexes from a previous classifier
  --only-status <csv>     statuses to select from --status-file (default: needs_recovery_email,needs_recovery_code)
  --start-index <n>       original account index lower bound (default: 0)
  --only-pending          select only Outlook connections still pending in xi-mail
  --max <n>               max accounts to process (default: 5)
  --max-failures <n>      stop the run after this many non-success results (default: 5; 0 disables)
  --concurrency <n>       workers; default 1 to avoid code collisions
  --recovery-emails <csv> rotate recovery mailboxes by account index (default: --recovery-email)
  --delay-seconds <n>     minimum delay between account attempts (default: 90)
  --failure-delay-seconds <n> extra cooldown after a provider/rate-limit failure (default: 300)
  --code-source <name>    local-imap or ximail (default: local-imap)
  --retry-attempts <n>    retries per transient account failure (default: 3)
  --retry-backoff-seconds <n> base retry backoff (default: failure cooldown)
  --proxy-files <csv>     backup proxy files, used only after network failures
  --wait-seconds <n>      Microsoft code wait window (default: 90)
  --trace                 write sanitized protocol trace JSONL
  --dry-run               only print selected accounts
  --import                import generated token records into xi-mail
  --sync                  sync imported token records after import
  --sync-top <n>          messages per sync request (default: 10)
`;
}

async function loadStatusIndexes(filePath, statuses) {
	if (!filePath || !existsSync(filePath)) {
		return null;
	}
	const selected = new Set();
	for (const line of (await readFile(filePath, 'utf8')).split(/\r?\n/)) {
		if (!line.trim()) {
			continue;
		}
		const row = JSON.parse(line);
		if (statuses.has(row.status)) {
			selected.add(Number(row.index));
		}
	}
	return selected;
}

async function loadCompletedIndexes(resultPath) {
	const completed = new Set();
	if (!existsSync(resultPath)) {
		return completed;
	}
	for (const line of (await readFile(resultPath, 'utf8')).split(/\r?\n/)) {
		if (!line.trim()) {
			continue;
		}
		const row = JSON.parse(line);
		if (row.status === 'success') {
			completed.add(Number(row.index));
		}
	}
	return completed;
}

async function appendJsonLine(filePath, value) {
	await appendFile(filePath, `${JSON.stringify(value)}\n`);
}

function tokenImportRecord(tokenRecord) {
	return {
		email: tokenRecord.email,
		refreshToken: tokenRecord.refreshToken,
		clientId: tokenRecord.clientId,
		provider: 'outlook',
		protocol: 'graph',
		authType: 'oauth2',
		scopes: tokenRecord.scopes,
		tokenEndpoint: tokenRecord.tokenEndpoint,
		metadata: {
			source: 'outlook-oauth-tokens-script',
			recoveryEmail: tokenRecord.recoveryEmail,
			createdAt: tokenRecord.createdAt,
		},
	};
}

function sleep(ms) {
	return new Promise(resolve => setTimeout(resolve, ms));
}

async function syncTokenRecords(xiMail, tokenRecords, { top = 10, concurrency = 2 } = {}) {
	const wanted = new Set(tokenRecords.map(record => record.email.toLowerCase()));
	const connections = await xiMail.listConnections();
	const targets = connections.filter(connection => (
		String(connection.provider || '').toLowerCase() === 'outlook'
		&& String(connection.authType || '').toLowerCase() === 'oauth2'
		&& wanted.has(String(connection.accountEmail || connection.email || '').toLowerCase())
	));

	let cursor = 0;
	let done = 0;
	const results = [];
	async function worker() {
		while (cursor < targets.length) {
			const index = cursor;
			cursor += 1;
			const connection = targets[index];
			try {
				const syncResult = await xiMail.syncConnection(connection.connectionId || connection.id, {
					folder: 'inbox',
					top,
					syncAll: false,
				});
				results[index] = {
					email: maskEmail(connection.accountEmail || connection.email),
					status: 'success',
					fetched: syncResult.fetched || 0,
					created: syncResult.created || 0,
					updated: syncResult.updated || 0,
				};
				console.log(`[sync] ${done + 1}/${targets.length} ${results[index].email} ok fetched=${results[index].fetched} created=${results[index].created}`);
			} catch (error) {
				results[index] = {
					email: maskEmail(connection.accountEmail || connection.email),
					status: 'error',
					error: String(error?.message || error).slice(0, 200),
				};
				console.log(`[sync] ${done + 1}/${targets.length} ${results[index].email} error`);
			}
			done += 1;
		}
	}
	await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()));
	return {
		total: targets.length,
		success: results.filter(row => row?.status === 'success').length,
		error: results.filter(row => row?.status === 'error').length,
		fetched: results.reduce((sum, row) => sum + Number(row?.fetched || 0), 0),
		created: results.reduce((sum, row) => sum + Number(row?.created || 0), 0),
		results,
	};
}

const args = process.argv.slice(2);
if (hasFlag(args, '--help') || hasFlag(args, '-h')) {
	console.log(usage());
	process.exit(0);
}

const envFile = optionValue(args, '--env-file', '/Users/lhiro/Desktop/project/research/codex-team-oauth/.env');
const recoveryEnvFile = optionValue(args, '--recovery-env-file', new URL('../.env.local', import.meta.url).pathname);
const env = {
	...process.env,
	...(existsSync(envFile) ? await loadDotenv(envFile) : {}),
	...(existsSync(recoveryEnvFile) ? await loadDotenv(recoveryEnvFile) : {}),
};
const accountFile = optionValue(args, '--file', env.OUTLOOK_FILE || '/Users/lhiro/Downloads/outlook.txt');
const outDir = optionValue(args, '--out-dir', '/tmp/xi-mail-outlook-oauth-run');
const recoveryEmail = optionValue(args, '--recovery-email', env.OUTLOOK_RECOVERY_EMAIL || 'lhiroooa@gmail.com');
const recoveryEmails = optionValue(args, '--recovery-emails', '')
	.split(',')
	.map(value => value.trim())
	.filter(Boolean);
if (!recoveryEmails.length) {
	recoveryEmails.push(recoveryEmail);
}
const delaySeconds = Math.max(0, numberOption(args, '--delay-seconds', 90));
const failureDelaySeconds = Math.max(
	delaySeconds,
	numberOption(args, '--failure-delay-seconds', 300),
);
const retryAttempts = Math.max(1, numberOption(args, '--retry-attempts', 3));
const retryBackoffSeconds = Math.max(
	failureDelaySeconds,
	numberOption(args, '--retry-backoff-seconds', failureDelaySeconds),
);
const proxyFiles = optionValue(args, '--proxy-files', '')
	.split(',')
	.map(value => value.trim())
	.filter(Boolean);
const backupProxies = [];
for (const proxyFile of proxyFiles) {
	if (!existsSync(proxyFile)) {
		continue;
	}
	const proxyUrl = (await readFile(proxyFile, 'utf8')).trim();
	if (/^(?:https?|socks5h?):\/\//i.test(proxyUrl)) {
		backupProxies.push(proxyUrl);
	}
}
const codeSource = optionValue(args, '--code-source', 'local-imap').toLowerCase();
const statusFile = optionValue(args, '--status-file', '');
const onlyStatuses = new Set(optionValue(args, '--only-status', 'needs_recovery_email,needs_recovery_code').split(',').map(value => value.trim()).filter(Boolean));
const startIndex = numberOption(args, '--start-index', 0);
const onlyPending = hasFlag(args, '--only-pending');
const max = numberOption(args, '--max', 5);
const maxFailures = Math.max(0, numberOption(args, '--max-failures', 5));
const concurrency = Math.max(1, numberOption(args, '--concurrency', 1));
const waitSeconds = numberOption(args, '--wait-seconds', 90);
const syncTop = numberOption(args, '--sync-top', 10);
const shouldTrace = hasFlag(args, '--trace');
const dryRun = hasFlag(args, '--dry-run');
const shouldImport = hasFlag(args, '--import');
const shouldSync = hasFlag(args, '--sync');
const resume = !hasFlag(args, '--no-resume');
// Shared across output directories so restarting the CLI cannot silently reset a stop.
const runPausePath = fileURLToPath(new URL('../.outlook-oauth-run.local/pause.json', import.meta.url));

try {
	await assertRunNotPaused(runPausePath);
} catch (error) {
	if (!(error instanceof RunPausedError)) throw error;
	console.log(JSON.stringify({
		total: 0,
		tokenCount: 0,
		aborted: true,
		persistedPause: true,
		stopReason: error.record.reason,
		pausedAt: error.record.pausedAt,
		index: error.record.index,
	}, null, 2));
	process.exit(2);
}

if (codeSource === 'local-imap') {
	const missing = recoveryEmails.filter(email => !hasLocalGmailCredentials(env, email));
	if (missing.length) {
		throw new Error('local gmail credentials not configured for: ' + missing.map(maskEmail).join(', '));
	}
}

await mkdir(outDir, { recursive: true });
const resultPath = path.join(outDir, 'results.jsonl');
const tokenPath = path.join(outDir, 'tokens.jsonl');
const summaryPath = path.join(outDir, 'summary.json');
const tracePath = path.join(outDir, 'trace.jsonl');

const xiMail = createXiMailClientFromEnv(env);
let accounts = parseAccountList(await readFile(accountFile, 'utf8')).map((account, index) => ({ ...account, index }));
const selectedIndexes = await loadStatusIndexes(statusFile, onlyStatuses);
if (selectedIndexes) {
	accounts = accounts.filter(account => selectedIndexes.has(account.index));
}
if (onlyPending) {
	const pendingEmails = new Set((await xiMail.listConnections())
		.filter(connection => String(connection.provider || '').toLowerCase() === 'outlook'
			&& String(connection.status || '').toLowerCase() === 'pending')
		.map(connection => String(connection.accountEmail || connection.email || '').toLowerCase()));
	accounts = accounts.filter(account => pendingEmails.has(account.email.toLowerCase()));
}
accounts = accounts.filter(account => account.index >= startIndex).slice(0, max);
if (resume) {
	const completed = await loadCompletedIndexes(resultPath);
	accounts = accounts.filter(account => !completed.has(account.index));
}

console.log(JSON.stringify({
	accountFile,
	outDir,
	recoveryEmails: recoveryEmails.map(maskEmail),
	delaySeconds,
	failureDelaySeconds,
	retryAttempts,
	retryBackoffSeconds,
	backupProxyCount: backupProxies.length,
	selected: accounts.length,
	startIndex,
	max,
	onlyPending,
	maxFailures,
	concurrency,
	trace: shouldTrace,
	dryRun,
	import: shouldImport,
	sync: shouldSync,
	samples: accounts.slice(0, 5).map(account => ({ index: account.index, email: maskEmail(account.email) })),
}, null, 2));

if (dryRun) {
	process.exit(0);
}

const codeProvider = codeSource === 'local-imap'
	? createLocalGmailCodeProvider({ env, waitSeconds })
	: createXiMailCodeProvider({ xiMailClient: xiMail, recoveryEmail: recoveryEmails[0], waitSeconds });
const client = new OutlookProtocolOAuthClient({
	clientId: optionValue(args, '--client-id', env.OAUTH_CLIENT_ID || undefined) || undefined,
	trace: shouldTrace ? row => appendJsonLine(tracePath, row) : null,
	log: message => console.log(message),
});

let cursor = 0;
let done = 0;
let failureCount = 0;
let stopReason = '';
const counters = {};
const tokenRecords = [];
let lastAttemptStartedAt = 0;

async function processAccount(account) {
	try {
		let result;
		let attempt = 0;
		let useBackupProxy = false;
		while (attempt < retryAttempts) {
			const minGapMs = delaySeconds * 1000;
			const waitMs = Math.max(0, minGapMs - (Date.now() - lastAttemptStartedAt));
			if (waitMs > 0) {
				await sleep(waitMs);
			}
			lastAttemptStartedAt = Date.now();
			const accountRecoveryEmail = recoveryEmails[(Math.abs(account.index) + attempt) % recoveryEmails.length];
			try {
				result = await client.authorize(account, {
					recoveryEmail: accountRecoveryEmail,
					codeProvider,
					proxyUrl: useBackupProxy && backupProxies.length
						? backupProxies[Math.max(0, attempt - 1) % backupProxies.length]
						: '',
					traceContext: { index: account.index, email: maskEmail(account.email), attempt: attempt + 1 },
				});
			} catch (error) {
				result = { status: 'error', detail: String(error?.message || error).slice(0, 300) };
			}
			const detail = String(result?.detail || '');
			const networkFailure = result?.status === 'error'
				&& /fetch failed|proxy fetch failed|timeout|aborted|ECONN|ENET|EHOST|ETIMEDOUT/i.test(detail);
			useBackupProxy = networkFailure && backupProxies.length > 0;
			const retryable = !result || /^(credential_email_send_failed|send_ott_failed|verify_code_failed|error)$/.test(result.status);
			if (!retryable || attempt + 1 >= retryAttempts) {
				break;
			}
			const backoffMs = retryBackoffSeconds * 1000 * (2 ** attempt);
			console.log(`[outlook-oauth] #${account.index} ${maskEmail(account.email)} retry ${attempt + 2}/${retryAttempts} after ${Math.round(backoffMs / 1000)}s`);
			await sleep(backoffMs);
			attempt += 1;
		}
		result ||= { status: 'error', detail: 'empty authorization result' };
		const transient = /^(credential_email_send_failed|send_ott_failed|verify_code_failed|error)$/.test(result.status);
		const safeResult = {
			index: account.index,
			createdAt: new Date().toISOString(),
			email: maskEmail(account.email),
			status: transient ? 'deferred' : result.status,
			reason: transient ? result.status : undefined,
			graphMail: result.graphMail ? maskEmail(result.graphMail) : undefined,
			url: result.url,
			detail: result.detail,
		};
		await appendJsonLine(resultPath, safeResult);
		if (result.status === 'success' && result.tokenRecord) {
			tokenRecords.push(result.tokenRecord);
			await appendJsonLine(tokenPath, result.tokenRecord);
			await chmod(tokenPath, 0o600).catch(() => {});
		} else if (result.status !== 'success') {
			failureCount += 1;
			if (result.status === 'provider_abuse' && !stopReason) {
				stopReason = 'provider_abuse';
			}
			if (maxFailures && failureCount >= maxFailures && !stopReason) {
				stopReason = `max_failures_reached:${failureCount}`;
			}
			if (stopReason) await pauseRun(runPausePath, { reason: stopReason, index: account.index });
		}
		const counterStatus = transient ? 'deferred' : result.status;
		counters[counterStatus] = (counters[counterStatus] || 0) + 1;
		console.log(`[outlook-oauth] ${done + 1}/${accounts.length} #${account.index} ${maskEmail(account.email)} => ${counterStatus}${transient ? ` (${result.status})` : ''}`);
		if (/^(credential_email_send_failed|send_ott_failed|verify_code_failed)$/.test(result.status)
			&& failureDelaySeconds > 0 && done + 1 < accounts.length && !stopReason) {
			await sleep(failureDelaySeconds * 1000);
		}
	} catch (error) {
		const safeResult = {
			index: account.index,
			createdAt: new Date().toISOString(),
			email: maskEmail(account.email),
			status: 'error',
			error: String(error?.message || error).slice(0, 300),
		};
		await appendJsonLine(resultPath, safeResult);
		counters.error = (counters.error || 0) + 1;
		failureCount += 1;
		if (maxFailures && failureCount >= maxFailures && !stopReason) {
			stopReason = `max_failures_reached:${failureCount}`;
		}
		if (stopReason) await pauseRun(runPausePath, { reason: stopReason, index: account.index });
		console.log(`[outlook-oauth] ${done + 1}/${accounts.length} #${account.index} ${maskEmail(account.email)} => error`);
	} finally {
		done += 1;
	}
}

async function worker() {
	while (cursor < accounts.length && !stopReason) {
		const index = cursor;
		cursor += 1;
		await processAccount(accounts[index]);
	}
}

await Promise.all(Array.from({ length: Math.min(concurrency, accounts.length) }, () => worker()));

const summary = {
	total: done,
	selectedTotal: accounts.length,
	aborted: Boolean(stopReason),
	stopReason,
	failureCount,
	...counters,
	tokenCount: tokenRecords.length,
	resultPath,
	tokenPath: existsSync(tokenPath) ? tokenPath : '',
};

if (shouldImport && tokenRecords.length) {
	summary.importSummary = await xiMail.importConnections(tokenRecords.map(tokenImportRecord), {
		ownerEmail: optionValue(args, '--owner', env.XI_MAIL_LOGIN_EMAIL || ''),
		label: optionValue(args, '--label', 'protocol-outlook-oauth'),
	});
}

if (shouldSync && tokenRecords.length) {
	summary.syncSummary = await syncTokenRecords(xiMail, tokenRecords, {
		top: syncTop,
		concurrency: Math.min(2, concurrency),
	});
}

await writeFile(summaryPath, JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
