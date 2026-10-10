#!/usr/bin/env node

import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasFlag, loadDotenv, optionValue, parseAccountList } from './lib/env.mjs';
import { auditOutlookPending } from './lib/outlook-pending-audit.mjs';
import { createXiMailClientFromEnv } from './lib/ximail-client.mjs';

const args = process.argv.slice(2);
if (hasFlag(args, '--help')) {
	console.log('Usage: node scripts/outlook-pending-audit.mjs [--refresh-snapshot] [--file <accounts>] [--env-file <env>]\nDefault: offline audit only. --refresh-snapshot reads Xi-Mail connections once; no mail sync or provider login.');
	process.exit(0);
}

const stateDir = fileURLToPath(new URL('../.outlook-oauth-run.local', import.meta.url));
const snapshotPath = path.join(stateDir, 'connections.json');
const issuesPath = path.join(stateDir, 'pending-report.json');
const reportPath = path.join(stateDir, 'pending-audit.json');
const accountFile = optionValue(args, '--file', '/Users/lhiro/Downloads/outlook.txt');
await mkdir(stateDir, { recursive: true, mode: 0o700 });

async function savePrivateJson(filePath, value) {
	await writeFile(filePath, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
	await chmod(filePath, 0o600);
}

if (hasFlag(args, '--refresh-snapshot')) {
	const envFile = optionValue(args, '--env-file', '/Users/lhiro/Desktop/project/research/codex-team-oauth/.env');
	const client = createXiMailClientFromEnv(await loadDotenv(envFile), { timeoutMs: 15000 });
	const connections = await client.listConnections();
	await savePrivateJson(snapshotPath, {
		capturedAt: new Date().toISOString(),
		connections: connections.map(connection => ({
			connectionId: connection.connectionId || connection.id,
			accountEmail: connection.accountEmail || connection.email,
			provider: connection.provider,
			protocol: connection.protocol,
			authType: connection.authType,
			status: connection.status,
		})),
	});
}

let snapshot;
try {
	snapshot = JSON.parse(await readFile(snapshotPath, 'utf8'));
} catch (error) {
	if (error.code !== 'ENOENT') throw error;
	throw new Error('Local connection snapshot missing; fetch one with --refresh-snapshot before an offline audit');
}
let issues = [];
try {
	issues = JSON.parse(await readFile(issuesPath, 'utf8')).knownPendingIssues || [];
} catch (error) {
	if (error.code !== 'ENOENT') throw error;
}
const accounts = parseAccountList(await readFile(accountFile, 'utf8'));
const report = auditOutlookPending({ accounts, connections: snapshot.connections, issues });
await savePrivateJson(reportPath, { snapshotAt: snapshot.capturedAt, ...report });
console.log(JSON.stringify({
	snapshotAt: snapshot.capturedAt,
	snapshotRefreshed: hasFlag(args, '--refresh-snapshot'),
	...report.summary,
	issuesByReason: report.review.reduce((counts, row) => {
		counts[row.reason] = (counts[row.reason] || 0) + 1;
		return counts;
	}, {}),
	reportPath,
	newTokenCount: 0,
	providerLoginAttempted: false,
}, null, 2));
