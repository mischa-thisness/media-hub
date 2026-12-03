import crypto from 'crypto';

// ============================================================
// Agent-surface guards for the embedded MCP / REST tool bridge (SEC-12)
//
// 1. validateToolArguments: checks tool arguments against the tool's declared inputSchema (the subset of
//    JSON Schema the MediaHub tool catalog uses) before any handler runs.
// 2. Destructive confirmation tokens: a destructive call without a token returns a summary plus a short-lived,
//    single-use token bound to the exact tool and arguments. Only a second call that echoes that token runs the
//    action, so text an agent reads elsewhere (a release title, a peer catalog entry) cannot pre-supply consent.
// ============================================================

export type JsonSchema = Record<string, any>;

function typeMatches(type: string, value: unknown): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
    case 'null':
      return value === null;
    default:
      return true;
  }
}

function validateValue(schema: JsonSchema, value: unknown, where: string, errors: string[]): void {
  if (!schema || typeof schema !== 'object') return;
  const declared = schema.type;
  if (declared !== undefined) {
    const types: string[] = Array.isArray(declared) ? declared : [declared];
    if (!types.some((t) => typeMatches(t, value))) {
      errors.push(`${where} must be of type ${types.join(' | ')}`);
      return;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((e: unknown) => e === value)) {
    errors.push(`${where} must be one of: ${schema.enum.map((e: unknown) => JSON.stringify(e)).join(', ')}`);
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) errors.push(`${where} must be >= ${schema.minimum}`);
    if (typeof schema.maximum === 'number' && value > schema.maximum) errors.push(`${where} must be <= ${schema.maximum}`);
  }
  if (typeof value === 'string') {
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push(`${where} must be at most ${schema.maxLength} characters`);
    }
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`${where} must be at least ${schema.minLength} characters`);
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) errors.push(`${where} must have at most ${schema.maxItems} items`);
    if (schema.items && typeof schema.items === 'object') {
      value.forEach((v, i) => validateValue(schema.items, v, `${where}[${i}]`, errors));
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value) && (schema.properties || schema.required)) {
    validateObject(schema, value as Record<string, unknown>, where, errors);
  }
}

function validateObject(schema: JsonSchema, obj: Record<string, unknown>, where: string, errors: string[]): void {
  const props: Record<string, JsonSchema> = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
  const prefix = where ? `${where}.` : '';
  for (const req of Array.isArray(schema.required) ? schema.required : []) {
    if (obj[req] === undefined || obj[req] === null) errors.push(`${prefix}${req} is required`);
  }
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null) continue;
    const propSchema = Object.prototype.hasOwnProperty.call(props, key) ? props[key] : undefined;
    if (!propSchema) {
      if (schema.additionalProperties === false) errors.push(`${prefix}${key} is not a recognised argument`);
      continue;
    }
    validateValue(propSchema, value, `${prefix}${key}`, errors);
  }
}

/**
 * Validates tool arguments against a tool's inputSchema. Optional arguments sent as null are treated as absent
 * and dropped from the returned copy, so handlers never see them.
 */
export function validateToolArguments(
  schema: JsonSchema,
  rawArgs: unknown
): { ok: true; args: Record<string, any> } | { ok: false; errors: string[] } {
  if (rawArgs !== undefined && rawArgs !== null && (typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
    return { ok: false, errors: ['arguments must be a JSON object'] };
  }
  const input = (rawArgs ?? {}) as Record<string, unknown>;
  const errors: string[] = [];
  validateObject(schema, input, '', errors);
  if (errors.length > 0) return { ok: false, errors: errors.slice(0, 20) };
  const args: Record<string, any> = {};
  for (const [k, v] of Object.entries(input)) {
    if (v !== undefined && v !== null) args[k] = v;
  }
  return { ok: true, args };
}

// ------------------------------------------------------------
// Two-step confirmation for destructive tool calls
// ------------------------------------------------------------

export const DESTRUCTIVE_CONFIRMATION_TTL_MS = 5 * 60_000;
const MAX_PENDING_CONFIRMATIONS = 200;

interface PendingConfirmation {
  tool: string;
  fingerprint: string;
  expiresAt: number;
}

const pendingConfirmations = new Map<string, PendingConfirmation>();

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((value as any)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function pruneConfirmations(now: number): void {
  for (const [token, entry] of pendingConfirmations) {
    if (entry.expiresAt <= now) pendingConfirmations.delete(token);
  }
  while (pendingConfirmations.size >= MAX_PENDING_CONFIRMATIONS) {
    const oldest = pendingConfirmations.keys().next().value;
    if (oldest === undefined) break;
    pendingConfirmations.delete(oldest);
  }
}

/** Issues a single-use token bound to `tool` and the normalised action parameters. */
export function issueDestructiveConfirmation(
  tool: string,
  params: Record<string, unknown>,
  now = Date.now()
): { token: string; expiresAt: number; expiresInSec: number } {
  pruneConfirmations(now);
  const token = `confirm_${crypto.randomBytes(18).toString('base64url')}`;
  const expiresAt = now + DESTRUCTIVE_CONFIRMATION_TTL_MS;
  pendingConfirmations.set(token, { tool, fingerprint: stableStringify(params), expiresAt });
  return { token, expiresAt, expiresInSec: Math.round(DESTRUCTIVE_CONFIRMATION_TTL_MS / 1000) };
}

export type ConfirmationCheck = 'ok' | 'unknown' | 'expired' | 'mismatch';

/**
 * Consumes a confirmation token. The token is deleted on any lookup that finds it, so a token whose arguments
 * do not match cannot be retried with different arguments.
 */
export function consumeDestructiveConfirmation(
  tool: string,
  params: Record<string, unknown>,
  token: unknown,
  now = Date.now()
): ConfirmationCheck {
  if (typeof token !== 'string' || !token) return 'unknown';
  const entry = pendingConfirmations.get(token);
  if (!entry) return 'unknown';
  pendingConfirmations.delete(token);
  if (entry.expiresAt <= now) return 'expired';
  if (entry.tool !== tool || entry.fingerprint !== stableStringify(params)) return 'mismatch';
  return 'ok';
}

/** For tests. */
export function clearDestructiveConfirmations(): void {
  pendingConfirmations.clear();
}

/**
 * True when a path sits under a folder of the removed Private Mode library (a path segment named "Whisparr").
 * Such torrents are never touched through the agent surface.
 */
export function isLegacyPrivatePath(p: unknown): boolean {
  if (typeof p !== 'string' || !p) return false;
  return p
    .split(/[\\/]+/)
    .some((seg) => seg.toLowerCase() === 'whisparr');
}
