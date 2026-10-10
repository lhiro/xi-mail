import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyPage, OutlookProtocolOAuthClient } from './outlook-oauth-client.mjs';

const redirectUri = 'http://localhost:8080';

test('identity confirmation takes precedence over generic verification copy', () => {
	const result = classifyPage({
		url: 'https://account.live.com/identity/confirm',
		text: '<title>Help us protect your account</title><script>rawProofList</script><p>Verification code</p>',
		redirectUri,
	});
	assert.equal(result.status, 'identity_confirm');
});

test('standalone code form remains a proof verification page', () => {
	const result = classifyPage({
		url: 'https://account.live.com/proofs/Verify',
		text: '<title>Enter the code we sent</title>',
		redirectUri,
	});
	assert.equal(result.status, 'proof_verify_code');
});

test('abuse protection stops before any form handling', () => {
	const result = classifyPage({
		url: 'https://account.live.com/Abuse',
		text: '<title>Help us protect your account</title><p>Verification code</p>',
		redirectUri,
	});
	assert.equal(result.status, 'provider_abuse');
});

test('account recovery is not treated as an OTP form', () => {
	const result = classifyPage({
		url: 'https://account.live.com/recover',
		text: '<title>Help us secure your account</title><p>We detected unusual activity. Approve the request in your Microsoft Authenticator app and change your password.</p>',
		redirectUri,
	});
	assert.equal(result.status, 'account_recovery_required');
});

test('recovery redirect in verification handler never requests a code', async () => {
	const client = new OutlookProtocolOAuthClient();
	const state = {
		codeProvider: () => assert.fail('must not request OTP for an account recovery page'),
	};
	const result = await client.handleVerifyForm(state, {
		url: 'https://account.live.com/recover',
		text: '<title>Help us secure your account</title><p>We detected unusual activity. Change your password.</p>',
	});
	assert.equal(result.status, 'account_recovery_required');
});

test('a login failure with a form terminates without another form submission', async () => {
	const client = new OutlookProtocolOAuthClient();
	client.followRedirects = async (_state, step) => step;
	client.postForm = () => assert.fail('must not resubmit a rejected login');
	const result = await client.finishOauth({}, {
		url: 'https://login.live.com/ppsecure/post.srf',
		text: '<p>Wrong password</p><form action="https://login.live.com/ppsecure/post.srf"><input name="login"></form>',
	});
	assert.equal(result.status, 'login_failed');
});
