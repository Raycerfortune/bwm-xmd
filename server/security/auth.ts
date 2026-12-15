import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import type { Request, Response, NextFunction } from 'express';
import {
  BOT_IDENTITY,
  STORAGE_PATHS,
  ensureStorageDirectories,
  normalizePhoneDigits,
} from '../config/constants.ts';
import { getDb, logSecurityEvent } from '../db/database.ts';

export interface AuthenticatedAdmin {
  id: number;
  name: string;
  role: 'OWNER' | 'ADMIN';
  email: string;
  phone: string;
  sessionId: string;
}

declare global {
  namespace Express {
    interface Request {
      admin?: AuthenticatedAdmin;
    }
  }
}

export const ADMIN_COOKIE_NAME = 'bwd_xmd_admin_session';
const PERMANENT_SESSION_TTL_MS = 365 * 24 * 60 * 60 * 1000; // 365 days

// ---------------------------------------------------------------------------
// Persistent AES-256-GCM Vault Key (for encrypted anti-delete payloads)
// ---------------------------------------------------------------------------
let cachedVaultKey: Buffer | null = null;

function getVaultKey(): Buffer {
  if (cachedVaultKey) return cachedVaultKey;
  ensureStorageDirectories();
  const keyPath = STORAGE_PATHS.vaultKeyPath;
  if (fs.existsSync(keyPath)) {
    const hex = fs.readFileSync(keyPath, 'utf8').trim();
    if (/^[0-9a-fA-F]{64}$/.test(hex)) {
      cachedVaultKey = Buffer.from(hex, 'hex');
      return cachedVaultKey;
    }
  }
  const fresh = crypto.randomBytes(32);
  fs.writeFileSync(keyPath, fresh.toString('hex'), { mode: 0o600 });
  cachedVaultKey = fresh;
  return cachedVaultKey;
}

export function encryptBuffer(plain: Buffer): Buffer {
  const key = getVaultKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  // Format: [12-byte IV][16-byte AUTH_TAG][CIPHERTEXT]
  return Buffer.concat([iv, tag, encrypted]);
}

export function decryptBuffer(payload: Buffer): Buffer {
  if (payload.length < 28) {
    throw new Error('Encrypted payload is corrupted or truncated.');
  }
  const key = getVaultKey();
  const iv = payload.subarray(0, 12);
  const tag = payload.subarray(12, 28);
  const data = payload.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

export function encryptText(plainText: string): string {
  const enc = encryptBuffer(Buffer.from(plainText, 'utf8'));
  return enc.toString('base64');
}

export function decryptText(encodedBase64: string): string {
  const raw = Buffer.from(encodedBase64, 'base64');
  return decryptBuffer(raw).toString('utf8');
}

// ---------------------------------------------------------------------------
// Path Confinement & SSRF Validation
// ---------------------------------------------------------------------------
export function resolveConfinedPath(baseDir: string, unsafeTarget: string): string {
  const resolvedBase = path.resolve(baseDir);
  const cleanName = path.basename(unsafeTarget);
  const resolved = path.resolve(resolvedBase, cleanName);
  if (!resolved.startsWith(resolvedBase + path.sep)) {
    throw new Error('Access denied: resolved path escapes allowed storage directory.');
  }
  return resolved;
}

function isPrivateOrBlockedHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    h === 'localhost' ||
    h === '0.0.0.0' ||
    h === '::1' ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h === 'metadata.google.internal'
  ) {
    return true;
  }

  const ipType = net.isIP(h);
  if (ipType === 4) {
    const parts = h.split('.').map(Number);
    const [a, b] = parts;
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  if (ipType === 6) {
    if (h === '::1' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) {
      return true;
    }
  }
  return false;
}

export function validateExternalUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Invalid URL format.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only HTTP and HTTPS URLs are permitted.');
  }
  if (isPrivateOrBlockedHost(parsed.hostname)) {
    throw new Error('Blocked local or private network address.');
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// Password Hashing (scrypt + timingSafeEqual)
// ---------------------------------------------------------------------------
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPasswordHash(password: string, storedHash: string): boolean {
  if (!storedHash || !storedHash.startsWith('scrypt$')) return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3) return false;
  const [, salt, hexKey] = parts;
  if (!salt || !hexKey) return false;
  try {
    const expected = Buffer.from(hexKey, 'hex');
    const actual = crypto.scryptSync(password, salt, 64);
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// ---------------------------------------------------------------------------
// Permanent Admin / Owner Authentication & Anti-Takeover Lock
// ---------------------------------------------------------------------------
export function isEnvOwnerPasscodeConfigured(): boolean {
  return Boolean(process.env.BWD_OWNER_PASSCODE && process.env.BWD_OWNER_PASSCODE.trim().length > 0);
}

export function isOwnerClaimed(): boolean {
  if (isEnvOwnerPasscodeConfigured()) return true;
  const db = getDb();
  const row = db
    .prepare(
      `SELECT password_hash, owner_locked FROM admin_accounts WHERE role = 'OWNER' AND is_active = 1 LIMIT 1`,
    )
    .get() as { password_hash?: string; owner_locked?: number } | undefined;
  return Boolean(row && (row.owner_locked === 1 || (row.password_hash && row.password_hash.length > 0)));
}

export function claimInitialOwnerPassword(params: {
  ownerEmail: string;
  ownerPhone: string;
  password: string;
}): { id: number; name: string; role: 'OWNER'; email: string; phone: string } {
  if (isEnvOwnerPasscodeConfigured()) {
    throw new Error('Owner credentials are locked by BWD_OWNER_PASSCODE environment secret.');
  }
  const db = getDb();
  const existing = db
    .prepare(`SELECT id, password_hash, owner_locked FROM admin_accounts WHERE role = 'OWNER' LIMIT 1`)
    .get() as { id: number; password_hash: string; owner_locked: number } | undefined;

  if (!existing) {
    throw new Error('Owner account record not initialized.');
  }
  if (existing.owner_locked === 1 || (existing.password_hash && existing.password_hash.length > 0)) {
    throw new Error('Ownership is permanently locked. No one can re-claim Owner access.');
  }

  // Strictly require George Bush's verified email AND phone so random visitors cannot hijack setup
  const emailClean = params.ownerEmail.trim().toLowerCase();
  const phoneClean = normalizePhoneDigits(params.ownerPhone);
  if (
    emailClean !== BOT_IDENTITY.owner.email.toLowerCase() ||
    phoneClean !== BOT_IDENTITY.owner.phoneIntl
  ) {
    logSecurityEvent({
      level: 'WARN',
      eventType: 'OWNER_CLAIM_REJECTED',
      actor: emailClean || phoneClean || 'unknown',
      target: 'OWNER_CLAIM',
      details: 'Rejected initial owner lock attempt with non-owner email/phone.',
    });
    throw new Error(
      'Verification failed: only Owner George Bush (registered owner email and phone) can initialize Owner access.',
    );
  }

  if (!params.password || params.password.trim().length < 8) {
    throw new Error('Owner passcode must be at least 8 characters long.');
  }

  const hash = hashPassword(params.password.trim());
  const tx = db.transaction(() => {
    const res = db
      .prepare(
        `UPDATE admin_accounts
         SET password_hash = ?, owner_locked = 1, updated_at = datetime('now')
         WHERE id = ? AND owner_locked = 0 AND (password_hash = '' OR password_hash IS NULL)`,
      )
      .run(hash, existing.id);
    if (res.changes === 0) {
      throw new Error('Ownership has already been claimed and permanently locked.');
    }
  });
  tx();

  logSecurityEvent({
    level: 'INFO',
    eventType: 'OWNER_LOCK_INITIALIZED',
    actor: BOT_IDENTITY.owner.name,
    target: 'OWNER_ACCOUNT',
    details: 'Owner password set and ownership permanently locked.',
  });

  return {
    id: existing.id,
    name: BOT_IDENTITY.owner.name,
    role: 'OWNER',
    email: BOT_IDENTITY.owner.email,
    phone: BOT_IDENTITY.owner.phoneIntl,
  };
}

export function authenticateAdminCredentials(params: {
  identifier: string;
  password: string;
}): { id: number; name: string; role: 'OWNER' | 'ADMIN'; email: string; phone: string } {
  const idRaw = params.identifier.trim();
  const pw = params.password.trim();
  if (!idRaw || !pw) {
    throw new Error('Admin identifier and passcode are required.');
  }

  const db = getDb();
  const normalizedPhone = normalizePhoneDigits(idRaw);
  const lower = idRaw.toLowerCase();

  const account = db
    .prepare(
      `SELECT id, name, role, email, phone_intl, password_hash, is_active
       FROM admin_accounts
       WHERE is_active = 1
         AND (
           LOWER(email) = ?
           OR phone_intl = ?
           OR LOWER(name) = ?
         )
       LIMIT 1`,
    )
    .get(lower, normalizedPhone, lower) as
    | {
        id: number;
        name: string;
        role: 'OWNER' | 'ADMIN';
        email: string;
        phone_intl: string;
        password_hash: string;
        is_active: number;
      }
    | undefined;

  if (!account) {
    logSecurityEvent({
      level: 'WARN',
      eventType: 'ADMIN_LOGIN_DENIED',
      actor: idRaw,
      target: 'AUTH',
      details: 'Sign-in attempt for unrecognized or non-admin account.',
    });
    throw new Error('Access denied: only verified Owner and authorized Admins may sign in.');
  }

  // 1. Check process.env master passcodes first (override any fallback)
  const envOwnerPass = process.env.BWD_OWNER_PASSCODE?.trim();
  const envAdminPass = process.env.BWD_ADMIN_PASSCODE?.trim();

  if (account.role === 'OWNER' && envOwnerPass) {
    if (timingSafeStringEqual(pw, envOwnerPass)) {
      return {
        id: account.id,
        name: account.name,
        role: 'OWNER',
        email: account.email,
        phone: account.phone_intl,
      };
    }
    throw new Error('Invalid Owner passcode.');
  }

  if (account.role === 'ADMIN' && envAdminPass && timingSafeStringEqual(pw, envAdminPass)) {
    return {
      id: account.id,
      name: account.name,
      role: 'ADMIN',
      email: account.email,
      phone: account.phone_intl,
    };
  }

  // 2. Check stored scrypt password hash in SQLite
  if (account.password_hash && verifyPasswordHash(pw, account.password_hash)) {
    return {
      id: account.id,
      name: account.name,
      role: account.role,
      email: account.email,
      phone: account.phone_intl,
    };
  }

  logSecurityEvent({
    level: 'WARN',
    eventType: 'ADMIN_LOGIN_BAD_PASS',
    actor: account.name,
    target: 'AUTH',
    details: 'Invalid passcode supplied during admin sign-in.',
  });
  throw new Error('Invalid passcode for this admin account.');
}

// ---------------------------------------------------------------------------
// Persistent Session Store (365-Day Permanent Signed Cookie)
// ---------------------------------------------------------------------------
function hashSessionToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export function createPermanentAdminSession(admin: {
  id: number;
  name: string;
  role: 'OWNER' | 'ADMIN';
  email: string;
  phone: string;
}): { token: string; expiresAt: string } {
  const token = crypto.randomBytes(36).toString('base64url');
  const tokenHash = hashSessionToken(token);
  const expiresAtDate = new Date(Date.now() + PERMANENT_SESSION_TTL_MS);
  const expiresAt = expiresAtDate.toISOString();

  getDb()
    .prepare(
      `INSERT INTO admin_sessions (session_hash, admin_id, expires_at)
       VALUES (?, ?, ?)`,
    )
    .run(tokenHash, admin.id, expiresAt);

  return { token, expiresAt };
}

export function verifySessionToken(rawToken: string): AuthenticatedAdmin | null {
  if (!rawToken || rawToken.length < 16) return null;
  const tokenHash = hashSessionToken(rawToken);
  const db = getDb();
  const row = db
    .prepare(
      `SELECT s.id as sess_id, s.expires_at, a.id, a.name, a.role, a.email, a.phone_intl, a.is_active
       FROM admin_sessions s
       JOIN admin_accounts a ON a.id = s.admin_id
       WHERE s.session_hash = ?
       LIMIT 1`,
    )
    .get(tokenHash) as
    | {
        sess_id: number;
        expires_at: string;
        id: number;
        name: string;
        role: 'OWNER' | 'ADMIN';
        email: string;
        phone_intl: string;
        is_active: number;
      }
    | undefined;

  if (!row || row.is_active !== 1) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    db.prepare(`DELETE FROM admin_sessions WHERE id = ?`).run(row.sess_id);
    return null;
  }

  return {
    id: row.id,
    name: row.name,
    role: row.role,
    email: row.email,
    phone: row.phone_intl,
    sessionId: String(row.sess_id),
  };
}

export function revokeSessionToken(rawToken: string): void {
  if (!rawToken) return;
  const tokenHash = hashSessionToken(rawToken);
  getDb().prepare(`DELETE FROM admin_sessions WHERE session_hash = ?`).run(tokenHash);
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

export function extractRequestToken(req: Request): string {
  const auth = req.headers.authorization;
  if (auth && auth.startsWith('Bearer ')) {
    return auth.slice(7).trim();
  }
  const cookies = parseCookies(req.headers.cookie);
  return cookies[ADMIN_COOKIE_NAME] || '';
}

function isHttpsRequest(req?: Request): boolean {
  if (!req) return true;
  if (req.secure) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  return proto.split(',').some((p) => p.trim() === 'https');
}

export function setPermanentSessionCookie(res: Response, token: string, req?: Request): void {
  const maxAgeSeconds = Math.floor(PERMANENT_SESSION_TTL_MS / 1000);
  const https = isHttpsRequest(req);
  const cookieParts = [
    `${ADMIN_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    `Max-Age=${maxAgeSeconds}`,
    'HttpOnly',
    ...(https ? ['Secure', 'SameSite=None', 'Partitioned'] : ['SameSite=Lax']),
  ];
  res.setHeader('Set-Cookie', cookieParts.join('; '));
}

export function clearPermanentSessionCookie(res: Response, req?: Request): void {
  const https = isHttpsRequest(req);
  const cookieParts = [
    `${ADMIN_COOKIE_NAME}=`,
    'Path=/',
    'Max-Age=0',
    'HttpOnly',
    ...(https ? ['Secure', 'SameSite=None', 'Partitioned'] : ['SameSite=Lax']),
  ];
  res.setHeader('Set-Cookie', cookieParts.join('; '));
}

function isSameOriginOrCustomHeader(req: Request): boolean {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    return true;
  }
  if (req.headers['x-requested-with'] === 'BWD-XMD') {
    return true;
  }
  const origin = req.headers.origin;
  const host = (req.headers['x-forwarded-host'] as string | undefined) || req.headers.host;
  if (origin && host) {
    try {
      const originHost = new URL(origin).host;
      if (originHost === host) return true;
    } catch {
      return false;
    }
  }
  // If bearer token was explicitly provided, CSRF cookie check isn't applicable
  if (req.headers.authorization?.startsWith('Bearer ')) {
    return true;
  }
  return false;
}

export function requireAdminAuth(req: Request, res: Response, next: NextFunction): void {
  if (!isSameOriginOrCustomHeader(req)) {
    res.status(403).json({ error: 'Cross-site mutation rejected.' });
    return;
  }
  const token = extractRequestToken(req);
  const admin = verifySessionToken(token);
  if (!admin) {
    res.status(401).json({ error: 'Owner or Admin authentication required.' });
    return;
  }
  req.admin = admin;
  next();
}

export function requireOwnerAuth(req: Request, res: Response, next: NextFunction): void {
  requireAdminAuth(req, res, () => {
    if (req.admin?.role !== 'OWNER') {
      res.status(403).json({ error: 'Only Owner George Bush can perform this action.' });
      return;
    }
    next();
  });
}

// ---------------------------------------------------------------------------
// WhatsApp Identity Role Check (verified JIDs/phones — never unverified names)
// ---------------------------------------------------------------------------
export function resolveWhatsAppRoleFromJid(
  rawJidOrPhone: string,
  fromMe = false,
): 'OWNER' | 'ADMIN' | 'USER' {
  const digits = normalizePhoneDigits(rawJidOrPhone.split('@')[0].split(':')[0]);
  if (digits === BOT_IDENTITY.owner.phoneIntl) return 'OWNER';
  if (digits === BOT_IDENTITY.secondAdmin.phoneIntl) return 'ADMIN';

  if (digits) {
    const db = getDb();
    const row = db
      .prepare(`SELECT role FROM admin_accounts WHERE phone_intl = ? AND is_active = 1 LIMIT 1`)
      .get(digits) as { role?: 'OWNER' | 'ADMIN' } | undefined;
    if (row?.role === 'OWNER' || row?.role === 'ADMIN') {
      return row.role;
    }
  }

  // Note: fromMe alone doesn't escalate third-party paired numbers to Owner unless their JID matches Owner/Admin
  if (fromMe && digits === BOT_IDENTITY.owner.phoneIntl) return 'OWNER';
  return 'USER';
}
