import crypto from 'crypto';
import fs from 'fs';
import type { IncomingMessage } from 'http';
import path from 'path';
import { MEDIAHUB_DIR } from './platform.js';

// ============================================================
// Local session secret (SEC-10)
//
// Loopback is shared by every OS user and every local process, and simple browser requests (body-less
// POSTs, <img> GETs) reach it without a CORS preflight. So "the request came from 127.0.0.1" does not
// prove it came from the hub owner's UI. The daemon therefore keeps a random secret in
// <data dir>/session.key (owner-only file mode; the data directory itself is per-user). Only processes
// running as the owner can read it:
//   - the macOS and Windows shells read the file and hand the value to the SPA and to their own
//     progress posts,
//   - a plain browser gets it once through `npm run tokens -- session-url` (URL fragment, never sent
//     to the server or logged), and the SPA keeps it in localStorage for that origin.
// Every state-changing local request on the client API (and the few GETs with side effects) must carry it
// in the X-MediaHub-Session header. A custom header can never be attached cross-origin without a CORS
// preflight, which the daemon does not grant.
//
// Not covered on purpose: the agent routes (/mcp, /api/v1/*, documented as loopback-without-token, they
// reject any browser Origin instead) and /api/hub/peer/remote/* (bearer token on every request).
//
// The secret is kept across restarts so open tabs and older shells keep working; delete session.key and
// restart the daemon to rotate it. MEDIAHUB_LOCAL_SESSION=off disables the check (upgrade escape hatch
// for shells that do not send the header yet; not recommended on shared machines).
// ============================================================

export const LOCAL_SESSION_HEADER = 'x-mediahub-session';
export const LOCAL_SESSION_FILE_NAME = 'session.key';
/** Error code the SPA and shells look for to fetch the secret again. */
export const LOCAL_SESSION_ERROR_CODE = 'local_session_required';

const SECRET_PATTERN = /^[A-Za-z0-9_-]{32,256}$/;

let cachedSecret: string | null = null;

export function getLocalSessionFile(): string {
  return path.join(MEDIAHUB_DIR, LOCAL_SESSION_FILE_NAME);
}

function readSecretFile(file: string): string | null {
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^﻿/, '').trim();
    return SECRET_PATTERN.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

function restrictMode(file: string): void {
  if (process.platform === 'win32') return; // %LOCALAPPDATA% is already owner-only by its inherited ACL
  try {
    const st = fs.statSync(file);
    if ((st.mode & 0o077) !== 0) fs.chmodSync(file, 0o600);
  } catch {
    // ignore chmod failures on restricted filesystems
  }
}

/** The current secret; created with owner-only permissions on first use. */
export function getLocalSessionSecret(): string {
  if (cachedSecret) return cachedSecret;
  const file = getLocalSessionFile();
  const existing = readSecretFile(file);
  if (existing) {
    restrictMode(file);
    cachedSecret = existing;
    return existing;
  }
  const secret = crypto.randomBytes(32).toString('base64url');
  fs.mkdirSync(MEDIAHUB_DIR, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${secret}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  restrictMode(file);
  cachedSecret = secret;
  return secret;
}

/** Test hook: forget the cached value (the file is read again on next use). */
export function resetLocalSessionCache(): void {
  cachedSecret = null;
}

export function isLocalSessionEnforced(env: Record<string, string | undefined> = process.env): boolean {
  const raw = String(env.MEDIAHUB_LOCAL_SESSION ?? '').trim().toLowerCase();
  return !['0', 'off', 'false', 'no', 'disabled'].includes(raw);
}

export function hasValidLocalSession(req: IncomingMessage): boolean {
  const raw = req.headers[LOCAL_SESSION_HEADER];
  const presented = Array.isArray(raw) ? raw[0] : raw;
  if (!presented) return false;
  const expected = getLocalSessionSecret();
  const a = Buffer.from(String(presented).trim(), 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function normalizeRoutePath(reqPath: string): string {
  let p = reqPath;
  try {
    p = decodeURIComponent(reqPath);
  } catch {
    // keep the raw path; it simply will not match a side-effect GET below
  }
  p = p.toLowerCase().replace(/\/{2,}/g, '/');
  if (p.length > 1) p = p.replace(/\/+$/, '');
  return p || '/';
}

/**
 * GET routes that do work beyond reading when a flag is set. /ai/concierge and /scout no longer act on
 * force/generate (those moved to POST); they stay listed so an older client's flagged GET is held to the
 * same rule. /peer/status?refresh=1 re-downloads every peer's catalog and stays a GET for the phone app.
 */
const SIDE_EFFECT_GET_FLAGS: Record<string, string[]> = {
  '/api/hub/ai/concierge': ['force', 'generate'],
  '/api/hub/scout': ['force'],
  '/api/hub/peer/status': ['refresh'],
};

export function isSideEffectGet(reqPath: string, rawQuery: string): boolean {
  const flags = SIDE_EFFECT_GET_FLAGS[normalizeRoutePath(reqPath)];
  if (!flags) return false;
  const params = new URLSearchParams(rawQuery);
  // Any value counts: the handlers only act on "1", but there is no reason to let variants through unchecked.
  return flags.some((f) => params.has(f));
}

/** True when a local client-API request must prove it holds the session secret. */
export function localRequestNeedsSession(method: string | undefined, reqPath: string, rawQuery: string): boolean {
  const m = String(method || 'GET').toUpperCase();
  if (m === 'OPTIONS') return false;
  if (m !== 'GET' && m !== 'HEAD') return true;
  return isSideEffectGet(reqPath, rawQuery);
}

/**
 * The exact origins of this listener as a browser sees them (http://localhost:<port>, 127.0.0.1, [::1]).
 * Local requests may only carry one of these; any other port on localhost is a different web app.
 */
export function isSameListenerOrigin(originHeader: string, localPort: number | undefined): boolean {
  if (!localPort) return false;
  let parsed: URL;
  try {
    parsed = new URL(originHeader);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:') return false;
  if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) return false;
  const port = parsed.port ? Number(parsed.port) : 80;
  return port === localPort && parsed.pathname === '/' && !parsed.search && !parsed.username;
}
