import path from 'path';
import { fileURLToPath } from 'url';
import {
  ACCESS_SCOPES,
  DEFAULT_SCOPES,
  exportAccessTokenRecord,
  importAccessTokenRecord,
  LEGACY_TOKEN_SCOPES,
  SCOPE_DESCRIPTIONS,
  isAccessScope,
  isLegacyPeerTokenActive,
  issueAccessToken,
  listAccessTokens,
  retireLegacyPeerToken,
  revokeAccessToken,
  rotateAccessToken,
  type AccessScope,
  type AccessTokenKind,
} from './accessTokens.js';
import { recordAudit } from './auditLog.js';
import { getLocalSessionSecret } from './localSession.js';
import { MEDIAHUB_DIR } from './platform.js';

// ============================================================
// Access-token management CLI (SEC-3)
//
//   npm run tokens -- issue --name living-room-mac --kind peer
//   npm run tokens -- issue --name pixel --kind device --allow-downloads
//   npm run tokens -- list | rotate <id|name> | revoke <id|name> | retire-legacy | scopes
//   npm run tokens -- export <id|name>      (then "import '<json>'" on a second hub)
//
// Writes only token HASHES to <data dir>/secrets.json. The token itself is printed once and never stored.
// The running daemon notices the change on its next request; no restart is needed.
// ============================================================

const USAGE = `MediaHub access tokens

Usage:
  tokens list
  tokens scopes
  tokens issue --name <name> --kind peer|device [--scopes a,b,c] [--allow-downloads] [--unsigned]
  tokens rotate <id|name>
  tokens revoke <id|name>
  tokens export <id|name>
  tokens import '<json printed by export>'
  tokens retire-legacy
  tokens session-url [--port <port>]

  --kind peer      another MediaHub hub (default scopes: ${DEFAULT_SCOPES.peer.join(', ')})
  --kind device    a phone or tablet    (default scopes: ${DEFAULT_SCOPES.device.join(', ')})
  --scopes         replace the default scopes (see "tokens scopes")
  --allow-downloads  add the download scope for that kind (peer:download / client:download)
  --unsigned       peer tokens only: do not require signed requests (for a hub that is not upgraded yet)
  export / import  copy a token's record (hash only, never the token) to a second hub so one device
                   token works on both, e.g. the phone's primary and failover hub
  session-url      print the link that lets a plain browser on THIS machine use the local web UI
                   (carries the local session secret from session.key; do not share it)

Data directory: ${MEDIAHUB_DIR}`;

export interface CliResult {
  code: number;
  lines: string[];
}

function parseFlags(args: string[]): { flags: Map<string, string | true>; positional: string[] } {
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) flags.set(a.slice(2, eq), a.slice(eq + 1));
      else if (i + 1 < args.length && !args[i + 1].startsWith('--') && ['name', 'kind', 'scopes', 'port'].includes(a.slice(2))) {
        flags.set(a.slice(2), args[++i]);
      } else flags.set(a.slice(2), true);
    } else positional.push(a);
  }
  return { flags, positional };
}

function formatRecord(r: { id: string; name: string; kind: string; scopes: string[]; createdAt: number; requireSignature?: boolean; disabled?: boolean }): string {
  const created = r.createdAt ? new Date(r.createdAt).toISOString().slice(0, 10) : 'unknown';
  const flags = [r.requireSignature ? 'signed requests required' : '', r.disabled ? 'DISABLED' : ''].filter(Boolean).join(', ');
  return `${r.id}  ${r.kind.padEnd(6)}  ${r.name}  [${r.scopes.join(', ')}]  created ${created}${flags ? `  (${flags})` : ''}`;
}

export function runTokenCli(argv: string[]): CliResult {
  const [command, ...rest] = argv;
  const { flags, positional } = parseFlags(rest);
  const lines: string[] = [];
  try {
    switch (command) {
      case 'list': {
        const records = listAccessTokens();
        if (records.length === 0) lines.push('No per-device tokens issued yet.');
        for (const r of records) lines.push(formatRecord(r));
        if (isLegacyPeerTokenActive()) {
          lines.push('');
          lines.push(`Legacy shared peerToken is still accepted with: ${LEGACY_TOKEN_SCOPES.join(', ')} (unless legacyPeerTokenScopes overrides it).`);
          lines.push('Run "tokens retire-legacy" once every peer and device has its own token.');
        }
        return { code: 0, lines };
      }
      case 'scopes': {
        for (const s of ACCESS_SCOPES) lines.push(`${s.padEnd(18)} ${SCOPE_DESCRIPTIONS[s]}`);
        return { code: 0, lines };
      }
      case 'issue': {
        const name = typeof flags.get('name') === 'string' ? String(flags.get('name')) : '';
        const kindRaw = typeof flags.get('kind') === 'string' ? String(flags.get('kind')).toLowerCase() : '';
        if (!name || (kindRaw !== 'peer' && kindRaw !== 'device')) {
          return { code: 2, lines: ['issue needs --name <name> and --kind peer|device', '', USAGE] };
        }
        const kind = kindRaw as AccessTokenKind;
        let scopes: AccessScope[] = [...DEFAULT_SCOPES[kind]];
        if (typeof flags.get('scopes') === 'string') {
          const wanted = String(flags.get('scopes'))
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          const bad = wanted.filter((s) => !isAccessScope(s));
          if (bad.length > 0 || wanted.length === 0) {
            return { code: 2, lines: [`Unknown scope(s): ${bad.join(', ') || '(none given)'}. Run "tokens scopes" for the list.`] };
          }
          scopes = wanted as AccessScope[];
        }
        if (flags.has('allow-downloads')) scopes.push(kind === 'peer' ? 'peer:download' : 'client:download');
        const { token, record } = issueAccessToken({ name, kind, scopes, requireSignature: !flags.has('unsigned') });
        recordAudit({ identity: 'local-cli', action: 'token_issued', detail: { id: record.id, name: record.name, kind, scopes: record.scopes } });
        lines.push(`Issued ${kind} token "${record.name}" (id ${record.id}).`);
        lines.push(`Scopes: ${record.scopes.join(', ')}`);
        lines.push('');
        lines.push('Token (shown once, store it on that device only):');
        lines.push(token);
        lines.push('');
        lines.push(
          kind === 'peer'
            ? 'On the OTHER hub, put this value in secrets.json -> peers[] -> "token" of the entry that points at this hub.'
            : 'Enter this value as the hub token in the MediaHub Android app (Mesh settings).'
        );
        return { code: 0, lines };
      }
      case 'rotate': {
        if (!positional[0]) return { code: 2, lines: ['rotate needs a token id or name'] };
        const { token, record } = rotateAccessToken(positional[0]);
        recordAudit({ identity: 'local-cli', action: 'token_rotated', detail: { id: record.id, name: record.name } });
        lines.push(`Rotated "${record.name}" (id ${record.id}). The previous token no longer works.`);
        lines.push('');
        lines.push('New token (shown once):');
        lines.push(token);
        return { code: 0, lines };
      }
      case 'revoke': {
        if (!positional[0]) return { code: 2, lines: ['revoke needs a token id or name'] };
        const record = revokeAccessToken(positional[0]);
        recordAudit({ identity: 'local-cli', action: 'token_revoked', detail: { id: record.id, name: record.name } });
        lines.push(`Revoked "${record.name}" (id ${record.id}).`);
        return { code: 0, lines };
      }
      case 'export': {
        if (!positional[0]) return { code: 2, lines: ['export needs a token id or name'] };
        lines.push(JSON.stringify(exportAccessTokenRecord(positional[0])));
        return { code: 0, lines };
      }
      case 'import': {
        if (!positional[0]) return { code: 2, lines: ["import needs the JSON printed by 'tokens export'"] };
        let parsed: unknown;
        try {
          parsed = JSON.parse(positional.join(' '));
        } catch {
          return { code: 2, lines: ['import: that is not valid JSON'] };
        }
        const record = importAccessTokenRecord(parsed);
        recordAudit({ identity: 'local-cli', action: 'token_imported', detail: { id: record.id, name: record.name, kind: record.kind, scopes: record.scopes } });
        lines.push(`Imported ${record.kind} token "${record.name}" (id ${record.id}) with scopes: ${record.scopes.join(', ')}`);
        return { code: 0, lines };
      }
      case 'retire-legacy': {
        const removed = retireLegacyPeerToken();
        if (removed) recordAudit({ identity: 'local-cli', action: 'legacy_token_retired' });
        lines.push(
          removed
            ? 'Removed the shared peerToken from secrets.json. Outbound peers without their own "token" can no longer authenticate.'
            : 'secrets.json has no peerToken to remove.'
        );
        if ((process.env.MEDIAHUB_PEER_TOKEN || '').trim()) {
          lines.push('Note: MEDIAHUB_PEER_TOKEN is still set in the environment and keeps the legacy token active.');
        }
        return { code: 0, lines };
      }
      case 'session-url': {
        const portRaw = typeof flags.get('port') === 'string' ? String(flags.get('port')) : process.env.PORT || '3100';
        const port = Number(portRaw);
        if (!Number.isInteger(port) || port < 1 || port > 65535) return { code: 2, lines: [`session-url: invalid port "${portRaw}"`] };
        // The fragment is never sent to the daemon; the web UI stores it and removes it from the address bar.
        lines.push(`http://localhost:${port}/#mh-session=${getLocalSessionSecret()}`);
        lines.push('');
        lines.push('Open this link in a browser on this machine. It grants full control of the hub: do not share it.');
        return { code: 0, lines };
      }
      default:
        return { code: command ? 2 : 0, lines: [USAGE] };
    }
  } catch (err: any) {
    return { code: 1, lines: [`Error: ${err?.message ?? String(err)}`] };
  }
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  const result = runTokenCli(process.argv.slice(2));
  for (const line of result.lines) console.log(line);
  process.exitCode = result.code;
}
