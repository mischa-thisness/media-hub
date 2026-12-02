import type { Request, Response } from 'express';

export type HubEventTopic =
  | 'connected'
  | 'status'
  | 'playback'
  | 'library'
  | 'downloads'
  | 'watchlist'
  | 'collections'
  | 'hardware'
  | 'config';

export interface HubEvent {
  id: number;
  topic: HubEventTopic;
  timestamp: number;
  data: Record<string, any>;
}

type EventListener = (event: HubEvent) => void;

const listeners = new Set<EventListener>();
let nextEventId = 1;
const recentEvents: HubEvent[] = [];
const MAX_RECENT_EVENTS = 40;

export function emitHubEvent(topic: HubEventTopic, data: Record<string, any> = {}): HubEvent {
  const evt: HubEvent = {
    id: nextEventId++,
    topic,
    timestamp: Date.now(),
    data,
  };
  recentEvents.push(evt);
  if (recentEvents.length > MAX_RECENT_EVENTS) {
    recentEvents.shift();
  }
  for (const fn of Array.from(listeners)) {
    try {
      fn(evt);
    } catch {
      // Ignore individual subscriber write errors
    }
  }
  return evt;
}

export function getRecentHubEvents(limit = 20): HubEvent[] {
  return recentEvents.slice(-Math.max(1, Math.min(MAX_RECENT_EVENTS, limit)));
}

export function subscribeHubEvents(listener: EventListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getActiveSseClientCount(): number {
  return listeners.size;
}

export function writeSseEvent(res: Response, evt: HubEvent): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`id: ${evt.id}\nevent: ${evt.topic}\ndata: ${JSON.stringify(evt)}\n\n`);
}

export function attachSseStream(
  req: Request,
  res: Response,
  initialSnapshot: Record<string, any>,
  topicFilter?: Set<string>
): void {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  writeSseEvent(res, {
    id: nextEventId++,
    topic: 'connected',
    timestamp: Date.now(),
    data: initialSnapshot,
  });

  const unsubscribe = subscribeHubEvents((evt) => {
    if (topicFilter && topicFilter.size > 0 && !topicFilter.has(evt.topic)) return;
    writeSseEvent(res, evt);
  });

  const heartbeat = setInterval(() => {
    if (res.writableEnded || res.destroyed) {
      cleanup();
      return;
    }
    res.write(`: keepalive ${Date.now()}\n\n`);
  }, 25_000);
  heartbeat.unref?.();

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearInterval(heartbeat);
    unsubscribe();
  };

  req.on('close', cleanup);
  res.on('close', cleanup);
  res.on('error', cleanup);
}
