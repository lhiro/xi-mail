import { spawn } from 'node:child_process';

const PYTHON = String.raw`
import base64
import email
import email.header
import email.utils
import imaplib
import json
import re
import sys
from datetime import datetime, timezone
from urllib.parse import urlparse

req = json.load(sys.stdin)
user = req["user"]
password = req["password"]
host = req.get("host") or "imap.gmail.com"
port = int(req.get("port") or 993)
prefix = req["account_email"].split("@", 1)[0][:2]
after_ms = int(req.get("after_ms") or 0)
proxies = req.get("proxies") or [""]

def open_imap(proxy):
    if not proxy:
        return imaplib.IMAP4_SSL(host, port, timeout=12)
    import socks
    parsed = urlparse(proxy)
    proxy_types = {
        "http": socks.HTTP,
        "https": socks.HTTP,
        "socks5": socks.SOCKS5,
        "socks5h": socks.SOCKS5,
    }
    if parsed.scheme not in proxy_types or not parsed.hostname:
        raise ValueError("unsupported IMAP proxy")

    class ProxyIMAP4SSL(imaplib.IMAP4_SSL):
        def _create_socket(self, timeout):
            raw = socks.create_connection(
                (self.host, self.port),
                timeout=timeout,
                proxy_type=proxy_types[parsed.scheme],
                proxy_addr=parsed.hostname,
                proxy_port=parsed.port,
                proxy_username=parsed.username,
                proxy_password=parsed.password,
            )
            return self.ssl_context.wrap_socket(raw, server_hostname=self.host)

    return ProxyIMAP4SSL(host, port, timeout=12)

def decode_header(value):
    parts = []
    for chunk, charset in email.header.decode_header(value or ""):
        if isinstance(chunk, bytes):
            parts.append(chunk.decode(charset or "utf-8", errors="replace"))
        else:
            parts.append(chunk)
    return "".join(parts)

def body_text(message):
    chunks = []
    for part in message.walk() if message.is_multipart() else [message]:
        if part.get_content_type() not in ("text/plain", "text/html"):
            continue
        try:
            payload = part.get_payload(decode=True) or b""
            chunks.append(payload.decode(part.get_content_charset() or "utf-8", errors="replace"))
        except Exception:
            continue
    return "\n".join(chunks)

for proxy in proxies:
    client = None
    try:
        client = open_imap(proxy)
        client.login(user, password)
        for folder in ("INBOX", '"[Gmail]/All Mail"'):
            client.select(folder, readonly=True)
            criterion = ['SUBJECT "Microsoft account security code"']
            if after_ms:
                since = datetime.fromtimestamp((after_ms - 60000) / 1000, timezone.utc)
                criterion.extend(["SINCE", since.strftime("%d-%b-%Y")])
            status, data = client.search(None, *criterion)
            ids = (data[0] or b"").split()[-20:] if status == "OK" and data else []
            for uid in reversed(ids):
                status, fetched = client.fetch(uid, "(RFC822)")
                raw = b"".join(item[1] for item in fetched if isinstance(item, tuple))
                if not raw:
                    continue
                message = email.message_from_bytes(raw)
                sent_ms = 0
                try:
                    parsed = email.utils.parsedate_to_datetime(message.get("Date"))
                    sent_ms = int(parsed.replace(tzinfo=parsed.tzinfo or timezone.utc).timestamp() * 1000)
                except Exception:
                    pass
                if after_ms and sent_ms and sent_ms < after_ms - 60000:
                    continue
                subject = decode_header(message.get("Subject", ""))
                text = subject + "\n" + body_text(message)
                if prefix and not re.search(r"\b" + re.escape(prefix) + r"\*{2,}", text, re.I):
                    continue
                match = re.search(r"security code\s*:\s*(\d{6,8})", text, re.I)
                if not match:
                    match = re.search(r"Microsoft account security code[^0-9]{0,160}(\d{6,8})", text, re.I)
                if match:
                    print(match.group(1))
                    sys.exit(0)
    except Exception:
        # Try the next local proxy without disclosing credentials or message contents.
        pass
    finally:
        if client is not None:
            try:
                client.logout()
            except Exception:
                pass
`;

function sleep(ms) {
	return new Promise(resolve => setTimeout(resolve, ms));
}

function runPython(payload, timeoutMs = 15000) {
	return new Promise((resolve) => {
		const child = spawn('python3', ['-c', PYTHON], { stdio: ['pipe', 'pipe', 'ignore'] });
		let output = '';
		const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
		child.stdout.on('data', chunk => { output += chunk.toString(); });
		child.on('error', () => { clearTimeout(timer); resolve(''); });
		child.on('close', () => { clearTimeout(timer); resolve(output.trim()); });
		child.stdin.end(JSON.stringify(payload));
	});
}

function parseAccounts(value = '') {
	const accounts = new Map();
	for (const item of String(value).split(',')) {
		const [email, password] = item.split('----');
		if (email && password) {
			accounts.set(email.trim().toLowerCase(), password.trim());
		}
	}
	return accounts;
}

function configuredPasswords(env) {
	const passwords = parseAccounts(env?.GMAIL_ACCOUNTS || '');
	for (const [email, password] of parseAccounts(env?.GMAIL_RECOVERY_ACCOUNTS || '')) {
		passwords.set(email, password);
	}
	if (env?.GMAIL_ADDRESS && env?.GMAIL_IMAP_PASSWORD) {
		passwords.set(String(env.GMAIL_ADDRESS).toLowerCase(), String(env.GMAIL_IMAP_PASSWORD));
	}
	return passwords;
}

export function hasLocalGmailCredentials(env, email) {
	return configuredPasswords(env).has(String(email || '').trim().toLowerCase());
}

export function createLocalGmailCodeProvider({ env, waitSeconds = 90, pollMs = 5000 } = {}) {
	const passwords = configuredPasswords(env);
	const host = env?.GMAIL_IMAP_HOST || 'imap.gmail.com';
	const port = Number(env?.GMAIL_IMAP_PORT || 993);
	const proxies = String(env?.GMAIL_IMAP_PROXIES || env?.GMAIL_IMAP_PROXY || '')
		.split(',').map(value => value.trim()).filter(Boolean);
	return async ({ accountEmail, recoveryEmail, afterMs }) => {
		const user = String(recoveryEmail || '').toLowerCase();
		const password = passwords.get(user);
		if (!password) {
			throw new Error(`local gmail credentials not found for ${user.slice(0, 2)}***`);
		}
		const deadline = Date.now() + waitSeconds * 1000;
		while (Date.now() < deadline) {
			const code = await runPython(
				{ user, password, host, port, proxies, account_email: accountEmail, after_ms: afterMs },
				Math.min(30000, Math.max(1000, deadline - Date.now())),
			);
			if (/^\d{6,8}$/.test(code)) {
				return code;
			}
			await sleep(pollMs);
		}
		throw new Error(`local gmail code not found for ${String(accountEmail).slice(0, 2)}***`);
	};
}
