import type { IncomingMessage } from 'http';

// ============================================================
// Request locality (SEC-1)
//
// "Local" is decided from the TCP socket, never from the client-supplied Host header.
// A request is local only when ALL of the following hold:
//   1. it did not arrive on the dedicated peer listener,
//   2. the socket's remote address is loopback,
//   3. it carries no reverse-proxy / forwarding headers (a loopback proxy such as
//      `tailscale serve` connects from 127.0.0.1 on behalf of a remote client), and
//   4. it has a Host header naming localhost / 127.0.0.1 / [::1] (DNS-rebinding defence;
//      this only ever narrows the decision, it never grants anything by itself).
// ============================================================

/** Headers that only exist when another hop relayed the request for someone else. */
const FORWARDING_HEADERS = [
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'x-forwarded-server',
  'forwarded',
  'x-real-ip',
  'x-client-ip',
  'true-client-ip',
  'cf-connecting-ip',
  'via',
];

const PEER_SURFACE = Symbol.for('mediahub.peerSurface');

export interface PeerSurfaceInfo {
  /** When true the peer listener also serves the non-agent, non-private client API (Android app). */
  clientApi: boolean;
}

export function isLoopbackAddress(addr: string | undefined | null): boolean {
  if (!addr) return false;
  let clean = String(addr).trim().toLowerCase();
  const zone = clean.indexOf('%');
  if (zone >= 0) clean = clean.slice(0, zone);
  if (clean === '::1' || clean === '0:0:0:0:0:0:0:1') return true;
  if (clean.startsWith('::ffff:')) clean = clean.slice(7);
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(clean);
  if (!m) return false;
  if (m.slice(1).some((part) => Number(part) > 255)) return false;
  return Number(m[1]) === 127;
}

/** Host header names this machine's loopback. A missing Host is NOT local. */
export function isLocalHostHeader(hostHeader: string | undefined | null): boolean {
  if (!hostHeader) return false;
  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(String(hostHeader).trim().toLowerCase());
}

export function hasForwardingHeaders(headers: IncomingMessage['headers'] | undefined): boolean {
  if (!headers) return false;
  for (const name of FORWARDING_HEADERS) {
    if (headers[name] !== undefined) return true;
  }
  // `tailscale serve` / funnel identity headers (Tailscale-User-Login, Tailscale-User-Name, ...)
  for (const name of Object.keys(headers)) {
    if (name.toLowerCase().startsWith('tailscale-')) return true;
  }
  return false;
}

export function markPeerSurface(req: IncomingMessage, info: PeerSurfaceInfo): void {
  (req as any)[PEER_SURFACE] = { clientApi: Boolean(info.clientApi) };
}

/** Non-null when the request arrived on the dedicated peer listener (never local, bearer mandatory). */
export function getPeerSurface(req: IncomingMessage): PeerSurfaceInfo | null {
  return ((req as any)[PEER_SURFACE] as PeerSurfaceInfo | undefined) ?? null;
}

export function isLocalRequest(req: IncomingMessage): boolean {
  if (getPeerSurface(req)) return false;
  if (!isLoopbackAddress(req.socket?.remoteAddress)) return false;
  if (hasForwardingHeaders(req.headers)) return false;
  return isLocalHostHeader(req.headers?.host);
}

// ============================================================
// Listener planning
// ============================================================

export function isLoopbackBindHost(host: string): boolean {
  const clean = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return clean === 'localhost' || isLoopbackAddress(clean);
}

/** Tailscale address space: 100.64.0.0/10 (CGNAT) and fd7a:115c:a1e0::/48. */
export function isTailscaleAddress(host: string): boolean {
  const clean = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(clean);
  if (m) return Number(m[1]) === 100 && Number(m[2]) >= 64 && Number(m[2]) <= 127;
  return clean.startsWith('fd7a:115c:a1e0:');
}

function isTruthyFlag(val: unknown): boolean {
  if (val === true) return true;
  return ['1', 'true', 'yes', 'on'].includes(String(val ?? '').trim().toLowerCase());
}

function isDisabledFlag(val: unknown): boolean {
  if (val === false) return true;
  return ['0', 'off', 'false', 'no', 'none', 'disabled'].includes(String(val ?? '').trim().toLowerCase());
}

export interface PeerListenerFileSettings {
  peerListenHost?: unknown;
  peerListenPort?: unknown;
  peerClientApi?: unknown;
}

export interface ListenerPlan {
  main: { host: string; port: number };
  /** null when the peer listener is disabled or its configuration was refused. */
  peer: { host: string; port: number; clientApi: boolean } | null;
  allowRemote: boolean;
  /** Set when the daemon must refuse to start. */
  fatal: string | null;
  warnings: string[];
}

export const DEFAULT_MAIN_PORT = 3100;
/** Peer listener defaults to main port + 10 (3110) on loopback, for a `tailscale serve` front end. */
export const PEER_PORT_OFFSET = 10;

/**
 * Decide where the two listeners bind. Pure (no I/O) so it can be unit-tested.
 * Environment variables win over secrets.json values.
 */
export function resolveListenerPlan(
  env: Record<string, string | undefined>,
  file: PeerListenerFileSettings = {}
): ListenerPlan {
  const warnings: string[] = [];
  const allowRemote = isTruthyFlag(env.MEDIAHUB_ALLOW_REMOTE);

  const mainHost = (env.HOST ?? '').trim() || '127.0.0.1';
  const mainPortRaw = Number(env.PORT ?? DEFAULT_MAIN_PORT);
  const mainPort = Number.isInteger(mainPortRaw) && mainPortRaw >= 0 && mainPortRaw <= 65535 ? mainPortRaw : DEFAULT_MAIN_PORT;

  let fatal: string | null = null;
  if (!isLoopbackBindHost(mainHost)) {
    if (!allowRemote) {
      fatal =
        `Refusing to start: HOST=${mainHost} would expose the local UI/REST/MCP listener beyond loopback. ` +
        'Keep HOST on 127.0.0.1 and reach the hub remotely through the peer listener ' +
        '(MEDIAHUB_PEER_HOST / MEDIAHUB_PEER_PORT, bearer token mandatory). ' +
        'Set MEDIAHUB_ALLOW_REMOTE=1 only if you really want the main listener reachable from other machines; ' +
        'every non-loopback request then needs a bearer token.';
    } else {
      warnings.push(
        `MEDIAHUB_ALLOW_REMOTE=1: main listener bound to ${mainHost}. Requests that are not from loopback require a bearer token on every route.`
      );
    }
  }

  const rawPeerPort = env.MEDIAHUB_PEER_PORT ?? file.peerListenPort;
  const rawPeerHost = String(env.MEDIAHUB_PEER_HOST ?? file.peerListenHost ?? '').trim();
  const clientApi = isTruthyFlag(env.MEDIAHUB_PEER_CLIENT_API ?? file.peerClientApi);

  let peer: ListenerPlan['peer'] = null;
  const peerDisabled = rawPeerPort !== undefined && rawPeerPort !== '' && isDisabledFlag(rawPeerPort);
  if (!peerDisabled) {
    const peerHost = rawPeerHost || '127.0.0.1';
    let peerPort = mainPort > 0 ? mainPort + PEER_PORT_OFFSET : 0;
    let portOk = true;
    if (rawPeerPort !== undefined && String(rawPeerPort).trim() !== '') {
      const n = Number(rawPeerPort);
      if (Number.isInteger(n) && n > 0 && n <= 65535) peerPort = n;
      else {
        portOk = false;
        warnings.push(`Peer listener disabled: MEDIAHUB_PEER_PORT / peerListenPort "${String(rawPeerPort)}" is not a valid port.`);
      }
    }
    if (portOk && peerPort > 65535) {
      portOk = false;
      warnings.push('Peer listener disabled: derived port is out of range; set MEDIAHUB_PEER_PORT explicitly.');
    }
    if (portOk && peerPort === mainPort && mainPort !== 0) {
      portOk = false;
      warnings.push('Peer listener disabled: it must not share the main listener port.');
    }
    if (portOk && !isLoopbackBindHost(peerHost) && !isTailscaleAddress(peerHost) && !allowRemote) {
      portOk = false;
      warnings.push(
        `Peer listener disabled: MEDIAHUB_PEER_HOST=${peerHost} is neither loopback nor a Tailscale address. ` +
          'Bind it to 127.0.0.1 (behind `tailscale serve`) or to this machine\'s Tailscale IP, or set MEDIAHUB_ALLOW_REMOTE=1 to override.'
      );
    }
    if (portOk) peer = { host: peerHost, port: peerPort, clientApi };
  }

  return { main: { host: mainHost, port: mainPort }, peer, allowRemote, fatal, warnings };
}
