import { HttpError, clientIp, json, rateLimit, readBody, sha256 } from "./http.ts";

/**
 * Sealed clips (/clip/). The browser encrypts the text before it gets here and keeps the key in
 * the link's #fragment, so this code only ever handles ciphertext. The page shows a fingerprint
 * instead of the text; the only way to read a clip is to copy it and paste it somewhere.
 */
export interface ClipEnv {
  DB: D1Database;
}

const EXPIRIES: Record<string, number> = { "1h": 3_600, "1d": 86_400, "7d": 604_800, "30d": 2_592_000 };
// 100,000 characters of text can be up to 400 KB of UTF-8; base64 adds a third.
const MAX_CIPHERTEXT = 540_000;
const BODY_LIMIT = 600_000;
const ID = /^[A-Za-z0-9]{12}$/;
const B64URL = /^[A-Za-z0-9_-]+$/;
const GONE = "This clip has expired, was already copied, or never existed.";

function base64url(value: unknown, label: string, length?: number, max = 100): string {
  if (typeof value !== "string" || !B64URL.test(value)) throw new HttpError(400, `${label} is not valid.`);
  if (length !== undefined ? value.length !== length : value.length > max) throw new HttpError(400, `${label} is not valid.`);
  return value;
}

function newId(): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  // 248 is the largest multiple of 62 below 256, so every character is equally likely.
  const out: string[] = [];
  while (out.length < 12) {
    for (const byte of crypto.getRandomValues(new Uint8Array(24))) {
      if (byte < 248 && out.length < 12) out.push(alphabet[byte % 62]!);
    }
  }
  return out.join("");
}

function clipId(raw: string): string {
  if (!ID.test(raw)) throw new HttpError(404, GONE);
  return raw;
}

const now = () => Math.floor(Date.now() / 1000);

export async function createClip(
  request: Request,
  env: ClipEnv,
  verifyTurnstile: (token: unknown) => Promise<void>,
): Promise<Response> {
  const body = await readBody(request, BODY_LIMIT);
  const ciphertext = base64url(body.ciphertext, "The sealed text", undefined, MAX_CIPHERTEXT);
  // 16 bytes is an empty text's GCM tag alone, which is 22 base64url characters.
  if (ciphertext.length <= 22) throw new HttpError(400, "There is no text to seal.");
  const iv = base64url(body.iv, "The nonce", 16);
  const keyCheck = base64url(body.keyCheck, "The key check", 43);
  const lifetime = typeof body.expires === "string" ? EXPIRIES[body.expires] : undefined;
  if (!lifetime) throw new HttpError(400, "Choose when the clip should expire.");
  if (typeof body.burn !== "boolean") throw new HttpError(400, "Say whether the clip should be deleted after one copy.");

  await rateLimit(
    env.DB,
    `clip:${await sha256(clientIp(request))}`,
    20,
    10 * 60,
    "You've sealed several clips in a short time. Please wait a few minutes and try again.",
  );
  await verifyTurnstile(body.turnstileToken);

  const id = newId();
  const deleteToken = [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const expiresAt = now() + lifetime;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM clips WHERE expires_at <= ?1").bind(now()),
    env.DB.prepare(
      `INSERT INTO clips (id, ciphertext, iv, key_check, fingerprint, burn, delete_hash, created_at, expires_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
    ).bind(id, ciphertext, iv, keyCheck, await sha256(ciphertext), body.burn ? 1 : 0, await sha256(deleteToken), new Date().toISOString(), expiresAt),
  ]);
  return json({ id, deleteToken, expiresAt: new Date(expiresAt * 1000).toISOString() }, { status: 201 });
}

/** What the page shows in place of the text: never the ciphertext itself. */
export async function clipInfo(env: ClipEnv, rawId: string): Promise<Response> {
  const row = await env.DB.prepare(
    "SELECT fingerprint, burn, created_at AS createdAt, expires_at AS expiresAt, length(ciphertext) AS size FROM clips WHERE id = ?1 AND expires_at > ?2",
  )
    .bind(clipId(rawId), now())
    .first<{ fingerprint: string; burn: number; createdAt: string; expiresAt: number; size: number }>();
  if (!row) throw new HttpError(404, GONE);
  return json({
    fingerprint: row.fingerprint,
    burn: row.burn === 1,
    createdAt: row.createdAt,
    expiresAt: new Date(row.expiresAt * 1000).toISOString(),
    // Decoded ciphertext less the 16-byte tag: the text's size in UTF-8 bytes.
    bytes: Math.max(Math.floor((row.size * 3) / 4) - 16, 0),
  });
}

/**
 * Hands the ciphertext to someone holding the key, for copying. A burn-after-copy clip is
 * deleted in the same statement, so two people opening it at once can't both get it.
 */
export async function openClip(request: Request, env: ClipEnv, rawId: string): Promise<Response> {
  const id = clipId(rawId);
  const body = await readBody(request, 1_000);
  const keyCheck = base64url(body.keyCheck, "The key check", 43);
  const row = await env.DB.prepare("SELECT key_check, burn FROM clips WHERE id = ?1 AND expires_at > ?2")
    .bind(id, now())
    .first<{ key_check: string; burn: number }>();
  if (!row) throw new HttpError(404, GONE);
  if (row.key_check !== keyCheck) throw new HttpError(403, "This link is incomplete. Ask for the full link, including everything after the #.");

  const query = row.burn
    ? "DELETE FROM clips WHERE id = ?1 AND key_check = ?2 AND expires_at > ?3 RETURNING ciphertext, iv, burn"
    : "SELECT ciphertext, iv, burn FROM clips WHERE id = ?1 AND key_check = ?2 AND expires_at > ?3";
  const clip = await env.DB.prepare(query).bind(id, keyCheck, now()).first<{ ciphertext: string; iv: string; burn: number }>();
  if (!clip) throw new HttpError(404, GONE);
  return json({ ciphertext: clip.ciphertext, iv: clip.iv, burned: clip.burn === 1 });
}

export async function deleteClip(request: Request, env: ClipEnv, rawId: string): Promise<Response> {
  const id = clipId(rawId);
  const body = await readBody(request, 1_000);
  if (typeof body.deleteToken !== "string" || !/^[0-9a-f]{48}$/.test(body.deleteToken)) {
    throw new HttpError(403, "Only the person who sealed this clip can delete it.");
  }
  const { meta } = await env.DB.prepare("DELETE FROM clips WHERE id = ?1 AND delete_hash = ?2")
    .bind(id, await sha256(body.deleteToken))
    .run();
  if (!meta.changes) throw new HttpError(404, "That clip is already gone.");
  return json({ ok: true });
}
