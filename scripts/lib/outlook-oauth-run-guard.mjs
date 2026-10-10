import { mkdir, open, readFile } from 'node:fs/promises';
import path from 'node:path';

export class RunPausedError extends Error {
	constructor(record) {
		super('Outlook OAuth run paused: ' + record.reason);
		this.name = 'RunPausedError';
		this.record = record;
	}
}

export async function readRunPause(filePath) {
	let text;
	try {
		text = await readFile(filePath, 'utf8');
	} catch (error) {
		if (error.code === 'ENOENT') return null;
		throw error;
	}
	const record = JSON.parse(text);
	if (record.version !== 1 || !/^(provider_abuse|max_failures_reached:\d+)$/.test(record.reason)
		|| !Number.isFinite(Date.parse(record.pausedAt))) {
		throw new Error('Invalid Outlook OAuth pause record; review local run state');
	}
	return record;
}

export async function assertRunNotPaused(filePath) {
	const record = await readRunPause(filePath);
	if (record) throw new RunPausedError(record);
}

export async function pauseRun(filePath, { reason, index, pausedAt = new Date().toISOString() }) {
	if (!/^(provider_abuse|max_failures_reached:\d+)$/.test(reason)
		|| !Number.isFinite(Date.parse(pausedAt))) {
		throw new Error('Invalid Outlook OAuth pause reason or timestamp');
	}
	await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
	let file;
	try {
		file = await open(filePath, 'wx', 0o600);
	} catch (error) {
		if (error.code === 'EEXIST') return readRunPause(filePath);
		throw error;
	}
	try {
		const record = { version: 1, reason, index: Number.isInteger(index) ? index : null, pausedAt };
		await file.writeFile(JSON.stringify(record, null, 2) + '\n');
		return record;
	} finally {
		await file.close();
	}
}
