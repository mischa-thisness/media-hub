import fs from 'fs';
import path from 'path';
import { MEDIAHUB_DIR } from './platform.js';

// ============================================================
// Remote-access audit trail (SEC-3)
//
// One JSON object per line in <data dir>/audit.log, recording WHICH token identity made each
// state-changing remote request (and every removal request, approval, rejection and token change).
// Never contains token values, request bodies or query strings.
// ============================================================

export interface AuditEntry {
  ts: number;
  /** Token id (or "legacy-shared" / "local" / "peer-pull:<name>"). */
  identity: string;
  identityName?: string;
  identityKind?: string;
  action: string;
  method?: string;
  path?: string;
  status?: number;
  detail?: Record<string, unknown>;
}

const AUDIT_FILE = path.join(MEDIAHUB_DIR, 'audit.log');
const AUDIT_MAX_BYTES = 2 * 1024 * 1024;

export function getAuditLogPath(): string {
  return AUDIT_FILE;
}

export function recordAudit(entry: Omit<AuditEntry, 'ts'> & { ts?: number }): void {
  const line = `${JSON.stringify({ ...entry, ts: entry.ts ?? Date.now() })}\n`;
  try {
    fs.mkdirSync(MEDIAHUB_DIR, { recursive: true });
    try {
      if (fs.statSync(AUDIT_FILE).size + line.length > AUDIT_MAX_BYTES) {
        fs.renameSync(AUDIT_FILE, `${AUDIT_FILE}.1`);
      }
    } catch {
      // no log yet
    }
    fs.appendFileSync(AUDIT_FILE, line, { mode: 0o600 });
  } catch {
    // Auditing must never take the daemon down (read-only or full disk).
  }
}

/** Newest-first tail of the audit log (current file, then the rotated one if more are wanted). */
export function readAuditTail(limit = 100): AuditEntry[] {
  const max = Math.max(1, Math.min(1000, Math.floor(limit) || 100));
  const out: AuditEntry[] = [];
  for (const file of [AUDIT_FILE, `${AUDIT_FILE}.1`]) {
    if (out.length >= max) break;
    let lines: string[] = [];
    try {
      lines = fs.readFileSync(file, 'utf8').split('\n');
    } catch {
      continue;
    }
    for (let i = lines.length - 1; i >= 0 && out.length < max; i--) {
      const raw = lines[i].trim();
      if (!raw) continue;
      try {
        out.push(JSON.parse(raw) as AuditEntry);
      } catch {
        // skip a torn line
      }
    }
  }
  return out;
}
