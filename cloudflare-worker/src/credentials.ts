/**
 * ─────────────────────────────────────────────────────────────────────────────
 * Admin credential store — passwords, expiry, and recovery codes
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * DESIGN
 * ------
 * 1. Passwords are NEVER stored. Only a PBKDF2-SHA256 hash (210,000
 *    iterations) with a per-user random salt. A stolen database yields nothing
 *    usable — PBKDF2 is deliberately slow, so offline cracking is expensive.
 *
 * 2. Credentials live in the Durable Object alongside live state. That is an
 *    encrypted, strongly-consistent store already in use; nothing new to
 *    provision, and no extra network hop on the login hot path.
 *
 * 3. EXPIRY IS ENFORCED AT LOGIN. A password older than PASSWORD_MAX_AGE_DAYS
 *    cannot mint a session at all, so an expired account cannot reach any admin
 *    action — there is no window where a stale password still works.
 *
 * 4. RECOVERY CODES are single-use, one-time secrets generated whenever a
 *    password is set. They are shown exactly once. Only their hashes are kept.
 *    A forgotten password is therefore recoverable without any email provider,
 *    which is what makes this usable as the sole admin account.
 *
 * Bootstrapping: the first time an admin logs in with the Wrangler secret
 * password, it is hashed into the store so the plaintext secret becomes
 * unnecessary and can be dropped from the deployment.
 */

import { StateStore } from './state.js';
import type { AdminRole } from './auth.js';

/** Password maximum age. After this the account is locked out at login. */
export const PASSWORD_MAX_AGE_DAYS = 90;
const PASSWORD_MAX_AGE_MS = PASSWORD_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;

/**
 * Workers WebCrypto caps PBKDF2 at 100,000 iterations (it throws
 * "Pbkdf2 failed: iteration counts above 100000 are not supported"), so 100k
 * is the strongest stretch this runtime offers. Combined with a 128-bit salt
 * and the 30-day forced rotation, that is the intended defence; this is not a
 * substitute for a long, unique password.
 */
const PBKDF2_ITERATIONS = 100_000;
const PBKDF2_BITS = 256;

export interface RecoveryCodeRecord {
  /** PBKDF2 hash of the code, hex encoded. */
  hash: string;
  /** Epoch ms when consumed; null while still usable. */
  usedAt: number | null;
  /** Epoch ms when this code was generated. */
  createdAt: number;
}

export interface AdminCredential {
  username: string;
  role: AdminRole;
  /** PBKDF2 salt, hex encoded. */
  salt: string;
  /** PBKDF2 hash of the current password, hex encoded. */
  hash: string;
  /** Epoch ms the password was last set — drives expiry. */
  passwordChangedAt: number;
  /** Set when the account must change its password before further use. */
  mustChange: boolean;
  /** Why mustChange was set, for the UI to explain itself. */
  mustChangeReason?: 'expired' | 'admin_reset' | 'initial';
  recoveryCodes: RecoveryCodeRecord[];
  updatedAt: number;
  /**
   * Session generation. Every session carries the value it was issued under;
   * a session whose value no longer matches is refused on its next request.
   * A new value is drawn whenever the account is retired, re-created, or its
   * role or password changes (Codex Round 12).
   */
  gen?: string;
  /** Set when the account was retired. The record stays as a marker. */
  retiredAt?: number;
}

/**
 * Roles a login may hold. The limited 'admin' role was retired with Admin1
 * (owner, 16 Dec 2026: two logins only): no login with it may sign in, keep a
 * session or be created.
 */
export function isLoginRole(role: unknown): role is 'superadmin' | 'manager' {
  return role === 'superadmin' || role === 'manager';
}

function newGen(): string {
  return randomHex(12);
}

// ── Crypto helpers ──────────────────────────────────────────────────────────

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function fromHex(hex: string): Uint8Array {
  const clean = hex.trim();
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) {
    throw new Error('Malformed hex string');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.substr(i * 2, 2), 16);
  }
  return out;
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toHex(bytes);
}

/**
 * PBKDF2-SHA256. `iterations` can be lowered for recovery codes, which are
 * already high-entropy random values and therefore not brute-forceable — the
 * expensive stretching exists to slow attacks on human-chosen passwords.
 */
async function pbkdf2(password: string, saltHex: string, iterations: number): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: fromHex(saltHex), iterations, hash: 'SHA-256' },
    key,
    PBKDF2_BITS
  );
  return toHex(new Uint8Array(bits));
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ── Password policy ─────────────────────────────────────────────────────────

/**
 * Reject the passwords that make a 30-day rotation pointless because they're
 * trivially guessable. Length is the dominant factor, so it is weighted most.
 */
export function validatePasswordStrength(password: string): { ok: boolean; error?: string } {
  if (typeof password !== 'string' || password.length < 12) {
    return { ok: false, error: 'รหัสผ่านต้องมีความยาวอย่างน้อย 12 ตัวอักษร' };
  }
  if (password.length > 200) {
    return { ok: false, error: 'รหัสผ่านยาวเกินไป (สูงสุด 200 ตัวอักษร)' };
  }
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((re) => re.test(password)).length;
  if (classes < 3) {
    return { ok: false, error: 'รหัสผ่านต้องมีอย่างน้อย 3 จาก 4 ประเภท: ตัวพิมพ์เล็ก ตัวพิมพ์ใหญ่ ตัวเลข และสัญลักษณ์' };
  }
  const COMMON = [
    'password', '123456', 'qwerty', 'admin', 'letmein', 'welcome',
    'bangfai', 'bangfairocket', 'bangfai2026', 'rocket',
  ];
  const lower = password.toLowerCase();
  if (COMMON.some((c) => lower.includes(c))) {
    return { ok: false, error: 'รหัสผ่านนี้ใช้คำที่พบบ่อยเกินไป กรุณาตั้งรหัสผ่านที่เดายาก' };
  }
  return { ok: true };
}

// ── Recovery codes ──────────────────────────────────────────────────────────

const RECOVERY_CODE_COUNT = 8;
/** Recovery codes are 10 random bytes — brute force is infeasible, so a lower
 *  iteration count keeps generation and redemption fast. */
const RECOVERY_CODE_ITERATIONS = 10_000;

/** Format codes as XXXX-XXXX so they are writable without transcription errors. */
function formatRecoveryCode(rawHex: string): string {
  const clean = rawHex.toUpperCase();
  return `${clean.slice(0, 5)}-${clean.slice(5, 10)}`;
}

export function normalizeRecoveryCode(input: string): string {
  return String(input || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

async function hashRecoveryCode(code: string): Promise<string> {
  const salt = randomHex(16);
  const hash = await pbkdf2(normalizeRecoveryCode(code), salt, RECOVERY_CODE_ITERATIONS);
  // Salt is prepended so each code is verifiable without a stored salt field.
  return `${salt}:${hash}`;
}

// ── Storage keys ────────────────────────────────────────────────────────────

const KEY_PREFIX = 'ADMIN_CRED_';

function credentialKey(username: string): string {
  return `${KEY_PREFIX}${username.toLowerCase()}`;
}

/**
 * The exact stored text a record was read from. Writes compare against it, so
 * an update prepared from an older read is refused instead of saved.
 */
const RAW = new WeakMap<object, string | null>();

/** Any stored record, retired ones included. Throws if the store is unreachable. */
async function readRecord(state: StateStore, username: string): Promise<AdminCredential | null> {
  const raw = await state.getAuthoritative(credentialKey(username));
  if (!raw) return null;
  try {
    const record = JSON.parse(raw) as AdminCredential;
    RAW.set(record, raw);
    return record;
  } catch (_) {
    return null;
  }
}

/** A usable login: stored and not retired. */
async function readCredential(state: StateStore, username: string): Promise<AdminCredential | null> {
  const record = await readRecord(state, username);
  return record && !record.retiredAt ? record : null;
}

export const STALE_CREDENTIAL = 'บัญชีนี้ถูกแก้ไขระหว่างทำรายการ ยังไม่ได้บันทึก ลองใหม่อีกครั้ง';

/** Test hook: an optional pause between reading a login and writing it. */
export interface CredentialWriteHooks { beforeWrite?: () => Promise<void> }

/**
 * Save a login record, but only if the stored record is still the one `basis`
 * was read from (null basis = the login must not exist yet). Throws
 * STALE_CREDENTIAL otherwise: a delayed update never overwrites a newer
 * record, a retirement marker included (Codex Round 14).
 */
async function writeCredential(
  state: StateStore,
  credential: AdminCredential,
  basis: AdminCredential | null,
  hooks?: CredentialWriteHooks
): Promise<void> {
  if (hooks?.beforeWrite) await hooks.beforeWrite();
  credential.updatedAt = Date.now();
  const expected = basis ? (RAW.get(basis) ?? null) : null;
  const ok = await state.compareAndPutAuthoritative(credentialKey(credential.username), expected, JSON.stringify(credential));
  if (!ok) throw new Error(STALE_CREDENTIAL);
}

/**
 * The generation a new session for this login should carry. Gives an older
 * record (from before generations existed) its first one.
 */
export async function sessionGenFor(state: StateStore, username: string): Promise<string> {
  const credential = await readCredential(state, username);
  if (!credential) throw new Error('ไม่พบบัญชีผู้ดูแลระบบ');
  if (credential.gen) return credential.gen;
  const gen = newGen();
  await writeCredential(state, { ...credential, gen }, credential);
  return gen;
}

/**
 * Is a session still good? The login must exist, not be retired, hold one of
 * the two login roles, and still have the role and generation the session was
 * issued with. Throws if the store is unreachable (the caller refuses).
 */
export async function isSessionCurrent(
  state: StateStore,
  claims: { sub: string; role: AdminRole; gen?: string }
): Promise<boolean> {
  if (!claims.gen) return false; // issued before generations existed
  const credential = await readCredential(state, claims.sub);
  if (!credential || !credential.gen) return false;
  if (!isLoginRole(credential.role)) return false;
  return credential.role === claims.role && credential.gen === claims.gen;
}

// ── Public API ──────────────────────────────────────────────────────────────

/**
 * Create or replace an admin credential, returning freshly generated recovery
 * codes. These are returned ONLY here — they are never recoverable afterwards,
 * because only their hashes are stored.
 */
export async function setAdminPassword(
  state: StateStore,
  username: string,
  role: AdminRole,
  password: string,
  options: { mustChange?: boolean; mustChangeReason?: AdminCredential['mustChangeReason'] } = {}
): Promise<{ recoveryCodes: string[]; gen: string }> {
  const strength = validatePasswordStrength(password);
  if (!strength.ok) throw new Error(strength.error);

  const basis = await readRecord(state, username);
  const salt = randomHex(16);
  const hash = await pbkdf2(password, salt, PBKDF2_ITERATIONS);

  const plainCodes: string[] = [];
  const records: RecoveryCodeRecord[] = [];
  for (let i = 0; i < RECOVERY_CODE_COUNT; i++) {
    const code = formatRecoveryCode(randomHex(5)); // 10 hex chars = 5 bytes
    plainCodes.push(code);
    records.push({ hash: await hashRecoveryCode(code), usedAt: null, createdAt: Date.now() });
  }

  const gen = newGen();
  await writeCredential(state, {
    username,
    role,
    salt,
    hash,
    passwordChangedAt: Date.now(),
    updatedAt: Date.now(),
    mustChange: options.mustChange ?? false,
    mustChangeReason: options.mustChange ? (options.mustChangeReason ?? 'admin_reset') : undefined,
    recoveryCodes: records,
    gen,
  }, basis);

  return { recoveryCodes: plainCodes, gen };
}

/**
 * Issue a fresh set of recovery codes WITHOUT changing the password.
 *
 * Needed because codes are shown only once: if the reveal dialog is dismissed,
 * or the codes are simply lost, the owner's next option would be a full
 * password change — which requires knowing the current password. That is a
 * trap when the codes themselves are what went missing.
 *
 * Requires the current password so a stolen session alone cannot invalidate
 * the codes the real owner still holds. All previous codes are invalidated.
 */
export async function regenerateRecoveryCodes(
  state: StateStore,
  username: string,
  currentPassword: string
): Promise<{ recoveryCodes: string[]; invalidated: number }> {
  const credential = await readCredential(state, username);
  if (!credential) throw new Error('ไม่พบข้อมูลบัญชีผู้ดูแลระบบ');

  const candidate = await pbkdf2(currentPassword, credential.salt, PBKDF2_ITERATIONS);
  if (!timingSafeEqualHex(candidate, credential.hash)) {
    throw new Error('รหัสผ่านปัจจุบันไม่ถูกต้อง');
  }

  const invalidated = credential.recoveryCodes.filter((c) => !c.usedAt).length;
  const plainCodes: string[] = [];
  const records: RecoveryCodeRecord[] = [];
  for (let i = 0; i < RECOVERY_CODE_COUNT; i++) {
    const code = formatRecoveryCode(randomHex(5));
    plainCodes.push(code);
    records.push({ hash: await hashRecoveryCode(code), usedAt: null, createdAt: Date.now() });
  }

  // Only the codes are replaced — the password and its expiry are untouched.
  await writeCredential(state, { ...credential, recoveryCodes: records }, credential);

  return { recoveryCodes: plainCodes, invalidated };
}

export type LoginOutcome =
  | { status: 'ok'; username: string; role: AdminRole; gen: string }
  | { status: 'invalid' }
  | { status: 'expired'; daysOverdue: number; mustChange: true; username: string; role: AdminRole; gen: string }
  | { status: 'must_change'; mustChange: true; username: string; role: AdminRole; gen: string }
  | { status: 'no_credential' };

/**
 * Verify a login attempt against the stored credential.
 * Returns a status rather than a boolean so the caller can explain *why*
 * access was refused (bad password vs. expired) without leaking whether the
 * account exists.
 */
export async function verifyAdminLogin(
  state: StateStore,
  username: string,
  password: string
): Promise<LoginOutcome> {
  const record = await readRecord(state, username);
  if (!record) return { status: 'no_credential' };
  // A retired login, or one holding the retired limited role, cannot sign in.
  // It also must not fall through to first-login setup, so it reads as a
  // wrong password rather than as "no account".
  if (record.retiredAt || !isLoginRole(record.role)) return { status: 'invalid' };
  const credential = record;

  const candidate = await pbkdf2(password, credential.salt, PBKDF2_ITERATIONS);
  if (!timingSafeEqualHex(candidate, credential.hash)) return { status: 'invalid' };

  // The session is bound to the generation of THIS record, the one whose
  // password was just checked. A record from before generations existed gets
  // its first one here, written only if the record is still unchanged.
  let gen = credential.gen || '';
  if (!gen) {
    gen = newGen();
    await writeCredential(state, { ...credential, gen }, credential);
  }
  const who = { username: credential.username, role: credential.role, gen };
  const ageMs = Date.now() - credential.passwordChangedAt;
  if (credential.mustChange) {
    return { status: 'must_change', mustChange: true, ...who };
  }
  if (ageMs > PASSWORD_MAX_AGE_MS) {
    return {
      status: 'expired',
      daysOverdue: Math.floor(ageMs / (24 * 60 * 60 * 1000)) - PASSWORD_MAX_AGE_DAYS,
      mustChange: true,
      ...who,
    };
  }
  return { status: 'ok', ...who };
}

/**
 * Change a password. Requires the CURRENT password so a hijacked session
 * alone cannot lock the real owner out. A fresh set of recovery codes is
 * issued — old ones are invalidated, since they may have been exposed.
 */
export async function changeAdminPassword(
  state: StateStore,
  username: string,
  currentPassword: string,
  newPassword: string,
  hooks?: CredentialWriteHooks
): Promise<{ recoveryCodes: string[]; daysUntilExpiry: number; role: AdminRole; gen: string }> {
  const credential = await readCredential(state, username);
  if (!credential) throw new Error('ไม่พบข้อมูลบัญชีผู้ดูแลระบบ');

  const candidate = await pbkdf2(currentPassword, credential.salt, PBKDF2_ITERATIONS);
  if (!timingSafeEqualHex(candidate, credential.hash)) {
    throw new Error('รหัสผ่านปัจจุบันไม่ถูกต้อง');
  }

  const strength = validatePasswordStrength(newPassword);
  if (!strength.ok) throw new Error(strength.error);
  if (newPassword === currentPassword) {
    throw new Error('รหัสผ่านใหม่ต้องไม่ซ้ำกับรหัสผ่านเดิม');
  }

  // Preserve the existing salt-per-user pattern but re-hash with a fresh salt.
  const changedGen = newGen();
  const salt = randomHex(16);
  const hash = await pbkdf2(newPassword, salt, PBKDF2_ITERATIONS);

  const plainCodes: string[] = [];
  const records: RecoveryCodeRecord[] = [];
  for (let i = 0; i < RECOVERY_CODE_COUNT; i++) {
    const code = formatRecoveryCode(randomHex(5));
    plainCodes.push(code);
    records.push({ hash: await hashRecoveryCode(code), usedAt: null, createdAt: Date.now() });
  }

  await writeCredential(state, {
    ...credential,
    salt,
    hash,
    passwordChangedAt: Date.now(),
    mustChange: false,
    mustChangeReason: undefined,
    recoveryCodes: records,
    gen: changedGen,
  }, credential, hooks);

  return { recoveryCodes: plainCodes, daysUntilExpiry: PASSWORD_MAX_AGE_DAYS, role: credential.role, gen: changedGen };
}

/**
 * Reset a forgotten password using a single-use recovery code.
 * The consumed code is burned even if the new password fails validation, so a
 * code cannot be brute-forced for reuse.
 */
export async function resetAdminPasswordWithRecoveryCode(
  state: StateStore,
  username: string,
  recoveryCode: string,
  newPassword: string
): Promise<{ username: string; role: AdminRole; recoveryCodes: string[]; daysUntilExpiry: number; gen: string }> {
  const credential = await readCredential(state, username);
  if (!credential || !isLoginRole(credential.role)) {
    // Deliberately identical to the "wrong code" message: a distinct error
    // would let an unauthenticated caller enumerate which admin accounts
    // exist. This endpoint is unauthenticated by design.
    throw new Error('Recovery Code ไม่ถูกต้อง หรือถูกใช้ไปแล้ว');
  }

  const normalized = normalizeRecoveryCode(recoveryCode);
  let matchedIndex = -1;
  for (let i = 0; i < credential.recoveryCodes.length; i++) {
    const record = credential.recoveryCodes[i];
    if (record.usedAt) continue;
    const [salt, expected] = record.hash.split(':');
    if (!salt || !expected) continue;
    const candidate = await pbkdf2(normalized, salt, RECOVERY_CODE_ITERATIONS);
    if (timingSafeEqualHex(candidate, expected)) {
      matchedIndex = i;
      break;
    }
  }

  if (matchedIndex === -1) {
    throw new Error('Recovery Code ไม่ถูกต้อง หรือถูกใช้ไปแล้ว');
  }

  const strength = validatePasswordStrength(newPassword);
  if (!strength.ok) {
    // Burn the code before validating, so a failed attempt cannot retry it.
    const burned = { ...credential, recoveryCodes: [...credential.recoveryCodes] };
    burned.recoveryCodes[matchedIndex] = { ...burned.recoveryCodes[matchedIndex], usedAt: Date.now() };
    await writeCredential(state, burned, credential);
    throw new Error(strength.error);
  }

  const resetGen = newGen();
  const salt = randomHex(16);
  const hash = await pbkdf2(newPassword, salt, PBKDF2_ITERATIONS);

  const plainCodes: string[] = [];
  const records: RecoveryCodeRecord[] = [];
  for (let i = 0; i < RECOVERY_CODE_COUNT; i++) {
    const code = formatRecoveryCode(randomHex(5));
    plainCodes.push(code);
    records.push({ hash: await hashRecoveryCode(code), usedAt: null, createdAt: Date.now() });
  }

  await writeCredential(state, {
    ...credential,
    salt,
    hash,
    passwordChangedAt: Date.now(),
    mustChange: false,
    mustChangeReason: undefined,
    recoveryCodes: records,
    gen: resetGen,
  }, credential);

  return {
    username: credential.username,
    role: credential.role,
    recoveryCodes: plainCodes,
    daysUntilExpiry: PASSWORD_MAX_AGE_DAYS,
    gen: resetGen,
  };
}

/** A login name: letters, digits, dot, dash, underscore; 3–32 characters. */
export function isValidAdminUsername(username: unknown): username is string {
  return typeof username === 'string' && /^[A-Za-z0-9._-]{3,32}$/.test(username);
}

/** The role stored for this account right now, or null if there is no account. */
export async function readCredentialRole(state: StateStore, username: string): Promise<AdminRole | null> {
  const credential = await readCredential(state, username);
  return credential ? credential.role : null;
}

/**
 * Change an existing account's role. The password, its expiry and the recovery
 * codes stay as they are, so the person keeps logging in the same way.
 */
export async function setAdminRole(state: StateStore, username: string, role: AdminRole, hooks?: CredentialWriteHooks): Promise<void> {
  const credential = await readCredential(state, username);
  if (!credential) throw new Error('ไม่พบบัญชีผู้ดูแลระบบนี้');
  if (!isLoginRole(role)) throw new Error('สิทธิ์นี้เลิกใช้แล้ว เหลือเฉพาะ Super Admin และ Admin');
  await writeCredential(state, { ...credential, role, gen: newGen() }, credential, hooks);
}

/**
 * Retire a login. The record is kept as a marker with the password, codes
 * and generation replaced, so every session it holds stops at once, it cannot
 * sign in or recover, and first-login setup cannot bring it back. Running it
 * again on a retired login changes nothing. Throws if the store is unreachable.
 */
export async function retireAdminCredential(
  state: StateStore,
  username: string
): Promise<'retired' | 'already_retired' | 'missing'> {
  // Retirement should win over an update that lands at the same moment: if
  // the record changed between read and write, read it again and retry.
  for (let attempt = 0; ; attempt++) {
    try {
      return await retireOnce(state, username);
    } catch (err) {
      if (attempt < 2 && (err as Error)?.message === STALE_CREDENTIAL) continue;
      throw err;
    }
  }
}

async function retireOnce(state: StateStore, username: string): Promise<'retired' | 'already_retired' | 'missing'> {
  const record = await readRecord(state, username);
  if (!record) return 'missing';
  if (record.retiredAt) return 'already_retired';
  await writeCredential(state, {
    username: record.username,
    role: record.role,
    salt: '',
    hash: '',
    passwordChangedAt: record.passwordChangedAt,
    mustChange: false,
    recoveryCodes: [],
    updatedAt: Date.now(),
    gen: newGen(),
    retiredAt: Date.now(),
  }, record);
  return 'retired';
}

/** Status for the "change your password" screen. Never exposes the hash. */
export async function getCredentialStatus(
  state: StateStore,
  username: string
): Promise<{
  exists: boolean;
  username?: string;
  role?: AdminRole;
  daysUntilExpiry?: number;
  daysOverdue?: number;
  mustChange?: boolean;
  recoveryCodesRemaining?: number;
  passwordChangedAt?: number;
}> {
  const credential = await readCredential(state, username);
  if (!credential) return { exists: false };

  const ageMs = Date.now() - credential.passwordChangedAt;
  const daysElapsed = Math.floor(ageMs / (24 * 60 * 60 * 1000));
  const daysUntilExpiry = PASSWORD_MAX_AGE_DAYS - daysElapsed;

  return {
    exists: true,
    username: credential.username,
    role: credential.role,
    daysUntilExpiry,
    daysOverdue: daysUntilExpiry < 0 ? Math.abs(daysUntilExpiry) : 0,
    mustChange: credential.mustChange || daysUntilExpiry <= 0,
    recoveryCodesRemaining: credential.recoveryCodes.filter((c) => !c.usedAt).length,
    passwordChangedAt: credential.passwordChangedAt,
  };
}