import assert from 'node:assert/strict';
import test from 'node:test';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { assertRunNotPaused, pauseRun, readRunPause, RunPausedError } from './outlook-oauth-run-guard.mjs';

async function fixture(t) {
	const dir = await mkdtemp(path.join(tmpdir(), 'outlook-run-guard-test-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return path.join(dir, 'state', 'pause.json');
}

test('new run has no persisted pause', async t => {
	const file = await fixture(t);
	assert.equal(await readRunPause(file), null);
	await assertRunNotPaused(file);
});

test('provider protection pause survives another invocation', async t => {
	const file = await fixture(t);
	await pauseRun(file, { reason: 'provider_abuse', index: 19 });
	await assert.rejects(assertRunNotPaused(file), error => (
		error instanceof RunPausedError && error.record.index === 19
	));
	assert.equal((await stat(file)).mode & 0o777, 0o600);
});

test('failure-limit pause is also persisted', async t => {
	const file = await fixture(t);
	await pauseRun(file, { reason: 'max_failures_reached:5', index: 42 });
	await assert.rejects(assertRunNotPaused(file), RunPausedError);
});

test('pause output contains no credentials or session data and preserves first stop', async t => {
	const file = await fixture(t);
	const first = await pauseRun(file, {
		reason: 'provider_abuse', index: 19, password: 'fixture-secret', url: 'https://example.test/?code=fixture-code',
	});
	const second = await pauseRun(file, { reason: 'max_failures_reached:5', index: 20 });
	assert.deepEqual(second, first);
	assert.doesNotMatch(await readFile(file, 'utf8'), /fixture-secret|fixture-code|password|url/);
});

test('malformed pause state fails closed', async t => {
	const file = await fixture(t);
	await pauseRun(file, { reason: 'provider_abuse', index: 19 });
	await writeFile(file, 'not-json');
	await assert.rejects(assertRunNotPaused(file), SyntaxError);
});

test('actual CLI exits before fetch or account reads even with a new output directory', async t => {
	const dir = await mkdtemp(path.join(tmpdir(), 'outlook-paused-cli-test-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const scripts = path.join(dir, 'scripts');
	await mkdir(scripts);
	await cp(new URL('./', import.meta.url), path.join(scripts, 'lib'), { recursive: true });
	const entry = path.join(scripts, 'outlook-oauth-tokens.mjs');
	await cp(new URL('../outlook-oauth-tokens.mjs', import.meta.url), entry);
	await pauseRun(path.join(dir, '.outlook-oauth-run.local', 'pause.json'), { reason: 'provider_abuse', index: 19 });
	const noFetch = 'data:text/javascript,' + encodeURIComponent('globalThis.fetch = () => { throw new Error("unexpected-network-request"); };');
	const result = spawnSync(process.execPath, [
		'--import', noFetch, '--', entry, '--only-pending', '--import',
		'--env-file', path.join(dir, 'missing-env'),
		'--recovery-env-file', path.join(dir, 'missing-recovery-env'),
		'--file', path.join(dir, 'missing-accounts'),
		'--out-dir', path.join(dir, 'new-output'),
	], { encoding: 'utf8', timeout: 5000 });
	assert.equal(result.status, 2, result.stderr);
	assert.equal(result.stderr, '');
	const report = JSON.parse(result.stdout);
	assert.equal(report.persistedPause, true);
	assert.equal(report.stopReason, 'provider_abuse');
	assert.equal(report.total, 0);
	assert.equal(report.tokenCount, 0);
	await assert.rejects(stat(path.join(dir, 'new-output')), { code: 'ENOENT' });
});
