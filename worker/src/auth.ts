// Passkey login for the single owner, recovery code and rate limits.
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { isoBase64URL } from "@simplewebauthn/server/helpers";

export const OWNER_ID = "owner";
const CHALLENGE_TTL = 300; // seconds; KV needs at least 60

type Purpose = "register-setup" | "register-recover" | "login";
interface StoredChallenge {
  challenge: string;
  purpose: Purpose;
}
interface CredentialRow {
  id: string;
  public_key: string;
  counter: number;
  transports: string | null;
}

export class AuthFailure extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

const rp = (env: Env) => {
  const origin = env.PUBLIC_ORIGIN as string;
  return { origin, id: new URL(origin).hostname };
};

async function credentials(env: Env) {
  const { results } = await env.DB.prepare(
    "SELECT id, public_key, counter, transports FROM credentials",
  ).all<CredentialRow>();
  return results;
}

export async function hasCredential(env: Env) {
  return (
    (await env.DB.prepare("SELECT 1 FROM credentials LIMIT 1").first()) !== null
  );
}

async function sha256(text: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return isoBase64URL.fromBuffer(new Uint8Array(digest));
}

// Compares two strings without leaking where they differ.
async function sameSecret(a: string, b: string) {
  const [x, y] = await Promise.all([sha256(a), sha256(b)]);
  let diff = x.length ^ y.length;
  for (let i = 0; i < x.length && i < y.length; i++)
    diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

// Fixed-window limit per client IP, kept in KV. Not atomic, which is fine
// for slowing down guessing; passkeys themselves cannot be guessed.
export async function rateLimit(
  env: Env,
  request: Request,
  name: string,
  max: number,
) {
  const ip = request.headers.get("CF-Connecting-IP") ?? "local",
    hour = Math.floor(Date.now() / 3_600_000),
    key = `ratelimit:${name}:${ip}:${hour}`,
    count = Number((await env.OAUTH_KV.get(key)) ?? 0);
  if (count >= max)
    throw new AuthFailure(
      "Zu viele Versuche. Bitte in einer Stunde erneut probieren.",
      429,
    );
  await env.OAUTH_KV.put(key, String(count + 1), { expirationTtl: 3_700 });
}

async function storeChallenge(env: Env, value: StoredChallenge) {
  const id = crypto.randomUUID();
  await env.OAUTH_KV.put(`webauthn:${id}`, JSON.stringify(value), {
    expirationTtl: CHALLENGE_TTL,
  });
  return id;
}

// A challenge works once, for the purpose it was issued for.
async function takeChallenge(env: Env, id: string, purposes: Purpose[]) {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new AuthFailure("Ungültige Anfrage.");
  const key = `webauthn:${id}`,
    raw = await env.OAUTH_KV.get(key);
  await env.OAUTH_KV.delete(key);
  const stored = raw ? (JSON.parse(raw) as StoredChallenge) : null;
  if (!stored || !purposes.includes(stored.purpose))
    throw new AuthFailure(
      "Die Anmeldung ist abgelaufen. Bitte die Seite neu laden.",
    );
  return stored;
}

// Registration needs the setup token while no passkey exists, afterwards the
// recovery code (which replaces the lost passkey).
export async function registrationOptions(env: Env, code: string) {
  const existing = await hasCredential(env);
  const ok = existing
    ? await checkRecoveryCode(env, code)
    : Boolean(env.SETUP_TOKEN) && (await sameSecret(code, env.SETUP_TOKEN));
  if (!ok)
    throw new AuthFailure(
      existing
        ? "Der Wiederherstellungscode stimmt nicht."
        : "Der Einrichtungscode stimmt nicht.",
      403,
    );
  const { id } = rp(env);
  const options = await generateRegistrationOptions({
    rpName: "Trainingsplan",
    rpID: id,
    userName: "Trainingsplan",
    userID: Uint8Array.from(new TextEncoder().encode(OWNER_ID)),
    attestationType: "none",
    authenticatorSelection: {
      residentKey: "required",
      userVerification: "required",
    },
  });
  const challengeId = await storeChallenge(env, {
    challenge: options.challenge,
    purpose: existing ? "register-recover" : "register-setup",
  });
  return { challengeId, options };
}

export async function verifyRegistration(
  env: Env,
  challengeId: string,
  response: RegistrationResponseJSON,
) {
  const stored = await takeChallenge(env, challengeId, [
      "register-setup",
      "register-recover",
    ]),
    { origin, id } = rp(env);
  const result = await verifyRegistrationResponse({
    response,
    expectedChallenge: stored.challenge,
    expectedOrigin: origin,
    expectedRPID: id,
    requireUserVerification: true,
  });
  if (!result.verified)
    throw new AuthFailure("Der Passkey konnte nicht geprüft werden.");
  const { credential } = result.registrationInfo;
  const recoveryCode = newRecoveryCode(),
    now = new Date().toISOString();
  const statements = [
    env.DB.prepare(
      "INSERT INTO credentials (id, public_key, counter, transports, created_at) VALUES (?, ?, ?, ?, ?)",
    ).bind(
      credential.id,
      isoBase64URL.fromBuffer(credential.publicKey),
      credential.counter,
      JSON.stringify(credential.transports ?? []),
      now,
    ),
    env.DB.prepare(
      "INSERT INTO auth_state (key, value) VALUES ('recovery_hash', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).bind(await sha256(normalizeCode(recoveryCode))),
  ];
  // Recovery means the old phone is gone: its passkeys stop working.
  if (stored.purpose === "register-recover")
    statements.unshift(env.DB.prepare("DELETE FROM credentials"));
  await env.DB.batch(statements);
  return { recoveryCode };
}

export async function loginOptions(env: Env) {
  const rows = await credentials(env);
  if (!rows.length)
    throw new AuthFailure("Es ist noch kein Passkey eingerichtet.", 409);
  const options = await generateAuthenticationOptions({
    rpID: rp(env).id,
    userVerification: "required",
    allowCredentials: rows.map((r) => ({
      id: r.id,
      transports: r.transports ? JSON.parse(r.transports) : undefined,
    })),
  });
  const challengeId = await storeChallenge(env, {
    challenge: options.challenge,
    purpose: "login",
  });
  return { challengeId, options };
}

// Returns the owner id when the assertion is valid; throws otherwise.
export async function verifyLogin(
  env: Env,
  challengeId: string,
  response: AuthenticationResponseJSON,
) {
  const stored = await takeChallenge(env, challengeId, ["login"]),
    row = await env.DB.prepare(
      "SELECT id, public_key, counter, transports FROM credentials WHERE id = ?",
    )
      .bind(response.id)
      .first<CredentialRow>();
  if (!row) throw new AuthFailure("Dieser Passkey ist nicht bekannt.", 403);
  const { origin, id } = rp(env);
  const result = await verifyAuthenticationResponse({
    response,
    expectedChallenge: stored.challenge,
    expectedOrigin: origin,
    expectedRPID: id,
    requireUserVerification: true,
    credential: {
      id: row.id,
      publicKey: isoBase64URL.toBuffer(row.public_key),
      counter: row.counter,
    },
  });
  if (!result.verified)
    throw new AuthFailure("Die Anmeldung wurde abgelehnt.", 403);
  await env.DB.prepare(
    "UPDATE credentials SET counter = ?, last_used_at = ? WHERE id = ?",
  )
    .bind(
      result.authenticationInfo.newCounter,
      new Date().toISOString(),
      row.id,
    )
    .run();
  return OWNER_ID;
}

async function checkRecoveryCode(env: Env, code: string) {
  const row = await env.DB.prepare(
    "SELECT value FROM auth_state WHERE key = 'recovery_hash'",
  ).first<{ value: string }>();
  return (
    !!row && (await sameSecret(await sha256(normalizeCode(code)), row.value))
  );
}

// The stored hash is over the normalized code (no dashes, upper case).
const normalizeCode = (code: string) =>
  code.toUpperCase().replace(/[^A-Z2-9]/g, "");

// 25 characters from an alphabet without look-alikes (no 0/O, 1/I/L),
// shown in groups of five; about 120 bits.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
function newRecoveryCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(25));
  const chars = [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join("");
  return chars.match(/.{5}/g)!.join("-");
}
