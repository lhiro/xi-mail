import { maskEmail } from './env.mjs';

function normalizedEmail(value) {
	return String(value || '').trim().toLowerCase();
}

export function auditOutlookPending({ accounts, connections, issues = [] }) {
	const source = new Map(accounts.map((account, index) => [
		normalizedEmail(account.email), { index, email: account.email },
	]));
	const knownIssues = new Map(issues.map(issue => [issue.index, issue]));
	const outlook = connections.filter(connection => String(connection?.provider || '').toLowerCase() === 'outlook');
	const pending = [];
	const review = [];

	for (const connection of outlook) {
		if (String(connection.status || '').toLowerCase() !== 'pending') continue;
		const email = normalizedEmail(connection.accountEmail || connection.email);
		const account = source.get(email);
		const item = {
			connectionId: connection.connectionId || connection.id,
			index: account?.index ?? null,
			email: maskEmail(account?.email || email),
			protocol: String(connection.protocol || ''),
			authType: String(connection.authType || ''),
		};
		if (!account) {
			review.push({ ...item, reason: 'source_account_missing' });
			continue;
		}
		const issue = knownIssues.get(account.index);
		// Historical reports contain masked addresses; require both index and
		// address to match before attaching an issue to the current source list.
		const issueMatches = issue && normalizedEmail(issue.email) === normalizedEmail(item.email);
		if (issueMatches && issue.status && issue.status !== 'success') {
			review.push({ ...item, reason: String(issue.status) });
			continue;
		}
		pending.push({ ...item, status: 'awaiting_authorization', loginVerified: false });
	}
	const summary = {
		outlookReady: outlook.filter(connection => String(connection.status || '').toLowerCase() === 'ready').length,
		outlookPending: pending.length + review.length,
		recordedIssues: review.length,
		awaitingAuthorization: pending.length,
	};
	return { summary, review, pending };
}
