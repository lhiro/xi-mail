import assert from 'node:assert/strict';
import test from 'node:test';
import { auditOutlookPending } from './outlook-pending-audit.mjs';

const accounts = [
	{ email: 'bad@example.com', password: 'fixture-password' },
	{ email: 'good@example.com', password: 'fixture-password' },
];
const connections = [
	{ id: 1, email: 'bad@example.com', provider: 'outlook', status: 'pending', protocol: 'graph', authType: 'oauth2' },
	{ id: 2, email: 'good@example.com', provider: 'outlook', status: 'pending', protocol: 'imap', authType: 'password' },
];

test('one protected account does not stop audit of later pending accounts', () => {
	const result = auditOutlookPending({
		accounts, connections,
		issues: [{ index: 0, email: 'ba***ad@example.com', status: 'provider_abuse' }],
	});
	assert.equal(result.review[0].reason, 'provider_abuse');
	assert.equal(result.pending[0].connectionId, 2);
	assert.equal(result.pending[0].loginVerified, false);
	assert.deepEqual(result.summary, { outlookReady: 0, outlookPending: 2, recordedIssues: 1, awaitingAuthorization: 1 });
});

test('ready Outlook and Gmail connections are not added to the pending list', () => {
	const result = auditOutlookPending({
		accounts,
		connections: [
			{ ...connections[0], status: 'ready' },
			{ ...connections[1], provider: 'gmail' },
		],
	});
	assert.equal(result.summary.outlookReady, 1);
	assert.equal(result.summary.outlookPending, 0);
});

test('missing source account is recorded without preventing later audits', () => {
	const result = auditOutlookPending({ accounts: [accounts[1]], connections });
	assert.equal(result.review[0].reason, 'source_account_missing');
	assert.equal(result.pending.length, 1);
});

test('stale issue index with another address is not applied to a new account', () => {
	const result = auditOutlookPending({
		accounts, connections,
		issues: [{ index: 0, email: 'ot***er@example.com', status: 'provider_abuse' }],
	});
	assert.equal(result.review.length, 0);
	assert.equal(result.pending.length, 2);
});

test('audit output contains no source passwords or snapshot secrets', () => {
	const result = auditOutlookPending({
		accounts,
		connections: connections.map(connection => ({ ...connection, secret: 'fixture-token' })),
	});
	assert.doesNotMatch(JSON.stringify(result), /fixture-password|fixture-token|password":|secret":/);
});
