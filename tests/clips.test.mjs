// End-to-end tests for sealed clips (/clip/ and /api/clips), against a local server.
// Same setup as api.test.mjs (local database with migrations applied, `npm run dev`).
// Each run seals a handful of clips, well under the 20-per-10-minutes limit.
import assert from 'node:assert/strict';
import { webcrypto as crypto } from 'node:crypto';
import { test } from 'node:test';

const BASE = process.env.BASE_URL ?? 'http://localhost:5173';
assert.match(new URL(BASE).hostname, /^(localhost|127\.0\.0\.1)$/, 'These tests only run against a local server.');

async function call(path, { method = 'GET', body, origin = BASE } = {}) {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(origin && method !== 'GET' ? { Origin: origin } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const raw = await response.text();
  let data = null;
  try { data = JSON.parse(raw); } catch { /* not JSON */ }
  return { status: response.status, data, raw, headers: response.headers };
}

const b64url = (bytes) => Buffer.from(bytes).toString('base64url');

/** Seals `text` the way public/js/clip.js does, returning what a link would carry. */
async function seal(text, { expires = '1h', burn = false } = {}) {
  const rawKey = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt']);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(text)));
  const keyCheck = b64url(await crypto.subtle.digest('SHA-256', rawKey));
  const body = { ciphertext: b64url(ciphertext), iv: b64url(iv), keyCheck, expires, burn, turnstileToken: 'XXXX.DUMMY.TOKEN.XXXX' };
  const result = await call('/api/clips', { method: 'POST', body });
  assert.equal(result.status, 201, result.raw);
  return { ...result.data, rawKey, keyCheck, body };
}

async function unseal(opened, rawKey) {
  const key = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['decrypt']);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(opened.iv, 'base64url') }, key, Buffer.from(opened.ciphertext, 'base64url'));
  return new TextDecoder().decode(plain);
}

test('the clip page is served, unindexed and locked down', async () => {
  const page = await call('/clip/');
  assert.equal(page.status, 200);
  assert.match(page.raw, /Secure Clipboard/);
  assert.match(page.headers.get('x-robots-tag') ?? '', /noindex/);
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  assert.match(page.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
});

test('a clip round-trips, and the server only ever holds ciphertext', async () => {
  const text = 'Wi-Fi: TREEZ-Guest / pässwörd 🔑\nline two';
  const clip = await seal(text);
  assert.match(clip.id, /^[A-Za-z0-9]{12}$/);

  const info = await call(`/api/clips/${clip.id}`);
  assert.equal(info.status, 200);
  assert.equal(info.data.burn, false);
  assert.match(info.data.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(info.data.bytes, new TextEncoder().encode(text).length);
  assert.ok(!('ciphertext' in info.data), 'info must not hand out the ciphertext');
  assert.ok(!info.raw.includes('TREEZ-Guest'));

  const opened = await call(`/api/clips/${clip.id}/open`, { method: 'POST', body: { keyCheck: clip.keyCheck } });
  assert.equal(opened.status, 200);
  assert.equal(opened.data.ciphertext, clip.body.ciphertext);
  assert.equal(await unseal(opened.data, clip.rawKey), text);

  // Not burned: it can be copied again.
  assert.equal((await call(`/api/clips/${clip.id}/open`, { method: 'POST', body: { keyCheck: clip.keyCheck } })).status, 200);
});

test('a link without the right key gets nothing', async () => {
  const clip = await seal('secret');
  const wrong = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const result = await call(`/api/clips/${clip.id}/open`, { method: 'POST', body: { keyCheck: wrong } });
  assert.equal(result.status, 403);
  assert.equal(result.data.ciphertext, undefined);
});

test('a burn-after-copy clip opens exactly once', async () => {
  const clip = await seal('one-time code 482913', { burn: true });
  assert.equal((await call(`/api/clips/${clip.id}`)).data.burn, true);

  const first = await call(`/api/clips/${clip.id}/open`, { method: 'POST', body: { keyCheck: clip.keyCheck } });
  assert.equal(first.status, 200);
  assert.equal(first.data.burned, true);
  assert.equal(await unseal(first.data, clip.rawKey), 'one-time code 482913');

  assert.equal((await call(`/api/clips/${clip.id}/open`, { method: 'POST', body: { keyCheck: clip.keyCheck } })).status, 404);
  assert.equal((await call(`/api/clips/${clip.id}`)).status, 404);
});

test('only the sender can delete a clip', async () => {
  const clip = await seal('delete me');
  const wrongToken = '0'.repeat(48);
  assert.equal((await call(`/api/clips/${clip.id}`, { method: 'DELETE', body: { deleteToken: wrongToken } })).status, 404);
  assert.equal((await call(`/api/clips/${clip.id}`, { method: 'DELETE', body: { deleteToken: 'nope' } })).status, 403);
  assert.equal((await call(`/api/clips/${clip.id}`)).status, 200);

  assert.equal((await call(`/api/clips/${clip.id}`, { method: 'DELETE', body: { deleteToken: clip.deleteToken } })).status, 200);
  assert.equal((await call(`/api/clips/${clip.id}`)).status, 404);
});

test('sealing refuses bad input and other sites', async () => {
  const good = (await seal('x')).body;
  const cases = [
    [{ ...good, ciphertext: '' }, 400],
    [{ ...good, ciphertext: 'not base64url!' }, 400],
    [{ ...good, ciphertext: 'A'.repeat(22) }, 400], // just a GCM tag: no text
    [{ ...good, iv: 'short' }, 400],
    [{ ...good, keyCheck: 'short' }, 400],
    [{ ...good, expires: '1y' }, 400],
    [{ ...good, burn: 'yes' }, 400]
  ];
  for (const [body, status] of cases) {
    assert.equal((await call('/api/clips', { method: 'POST', body })).status, status, JSON.stringify(body).slice(0, 80));
  }
  assert.equal((await call('/api/clips', { method: 'POST', body: { ...good, ciphertext: 'A'.repeat(540_001) } })).status, 400);
  assert.equal((await call('/api/clips', { method: 'POST', body: good, origin: 'https://evil.example' })).status, 403);
});

test('unknown and malformed clip ids are 404', async () => {
  for (const id of ['AAAAAAAAAAAA', 'short', '..%2F..%2Fadmin']) {
    assert.equal((await call(`/api/clips/${id}`)).status, 404, id);
  }
});
