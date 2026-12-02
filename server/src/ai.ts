import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { promisify } from 'util';
import { getDb, getSetting, listMediaByCategories, listPlaybackHistory, listUserRatings, listWatchlist } from './db.js';
import { detectNativePlayer, IS_WINDOWS, resolveAgy } from './platform.js';
import { fetchJson, getVault } from './vault.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '../..');

export type AiModelTier = 'neon-xhigh' | 'neon-high' | 'flash';

const MODEL_MAP: Record<AiModelTier, string> = {
  'neon-xhigh': 'gemini-4-neon-xhigh',
  'neon-high': 'gemini-4-neon-high',
  flash: 'gemini-3.8-flash-low',
};

export interface TitleSynthesis {
  model: string;
  generatedAt: number;
  verdict: string;
  headline: string;
  scoreSummary: string;
  pros: string[];
  caveats: string[];
  viewingAdvice: string;
  tasteFit: string;
  recommendations: Array<{ title: string; year?: string; mediaType: 'movie' | 'tv'; reason: string; tmdbId?: number; poster?: string | null }>;
}

export interface ConciergeBrief {
  model: string;
  generatedAt: number;
  greeting: string;
  summary: string;
  tasteProfile: string[];
  picks: Array<{
    title: string;
    year?: string;
    mediaType: 'movie' | 'tv';
    provider?: string;
    reason: string;
    matchScore: number;
    tmdbId?: number;
    poster?: string | null;
    backdrop?: string | null;
    rating?: number | null;
  }>;
  actionNotes: string[];
}

function extractJsonBlock(raw: string): any {
  const cleaned = raw.trim();
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : cleaned;
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
  }
  return JSON.parse(candidate);
}

async function runAgyJson(prompt: string, tier: AiModelTier = 'neon-xhigh', timeoutMs = 120000): Promise<{ data: any; model: string; durationSec: number }> {
  const agyBin = resolveAgy();
  if (!agyBin) {
    throw new Error('Antigravity CLI (agy) not installed or not in PATH');
  }
  const model = MODEL_MAP[tier] ?? MODEL_MAP['neon-xhigh'];
  const homeDir = os.homedir();
  const user = os.userInfo().username;
  const extraPaths = IS_WINDOWS
    ? [path.join(homeDir, '.local', 'bin'), process.env.PATH || '']
    : [path.join(homeDir, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', process.env.PATH || ''];
  const { stdout } = await execFileAsync(
    agyBin,
    [
      '--model',
      model,
      '--disable-slash-commands',
      '--output-format',
      'json',
      `--print=${prompt}`,
    ],
    {
      cwd: PROJECT_ROOT,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      env: {
        ...process.env,
        HOME: homeDir,
        USER: user,
        LOGNAME: user,
        XDG_CONFIG_HOME: path.join(homeDir, '.config'),
        PATH: extraPaths.filter(Boolean).join(path.delimiter),
      },
    }
  );
  const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
  let envelope: any = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const obj = JSON.parse(lines[i]);
      if (obj && typeof obj.response === 'string') {
        envelope = obj;
        break;
      }
    } catch {
      // skip non-json log lines
    }
  }
  if (!envelope) throw new Error('Antigravity CLI returned unexpected output');
  const parsed = extractJsonBlock(envelope.response);
  return { data: parsed, model, durationSec: Number(envelope.duration_seconds ?? 0) };
}

function readCortexTasteHints(): string {
  try {
    const userMd = path.join(os.homedir(), '.gemini', 'cortex', 'USER.md');
    if (!fs.existsSync(userMd)) return '';
    const text = fs.readFileSync(userMd, 'utf8');
    // Extract concise non-sensitive preference lines only (no paths, emails, legal/financial strings)
    const cleanLines = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#') && !/@|http|password|token|key|1099|court|bank/i.test(l))
      .slice(0, 6);
    return cleanLines.join(' ').slice(0, 320);
  } catch {
    return '';
  }
}

function getDisplayContext(): string {
  const player = detectNativePlayer().name;
  const osLabel = IS_WINDOWS ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux';
  return getSetting('display_profile', `4K HDR Display + ${player} (${osLabel})`);
}

function getTasteContextSummary(): string {
  const local = listMediaByCategories(['movie', 'tv_show'], 25);
  const history = listPlaybackHistory(15);
  const watchlist = listWatchlist().slice(0, 15);
  const ratings = listUserRatings(20);
  const libNames = local.map((x: any) => `${x.title}${x.year ? ` (${x.year})` : ''}`).join(', ');
  const histNames = history
    .map((h: any) => `${h.showTitle ? `${h.showTitle} S${h.seasonNum}E${h.episodeNum}` : h.title}${h.completed ? ' [watched]' : ` [${h.progressPct}%]`}`)
    .join(', ');
  const wlNames = watchlist.map((w: any) => w.title).join(', ');
  const ratedNames = ratings.map((r) => `${r.title} (${r.stars}/5★)`).join(', ');
  const cortex = readCortexTasteHints();
  return [
    `Library: ${libNames || 'none'}.`,
    `Recent Watch History: ${histNames || 'none'}.`,
    ratedNames ? `Personal Star Ratings: ${ratedNames}.` : '',
    `Watchlist: ${wlNames || 'none'}.`,
    cortex ? `Profile Context: ${cortex}.` : '',
    `Playback Setup: ${getDisplayContext()}.`,
  ]
    .filter(Boolean)
    .join(' ');
}

async function resolveTmdbCardQuick(title: string, mediaType: 'movie' | 'tv', year?: string) {
  const key = getVault().tmdbApiKey;
  if (!key) return null;
  try {
    const yr = year ? (mediaType === 'movie' ? `&year=${encodeURIComponent(year)}` : `&first_air_date_year=${encodeURIComponent(year)}`) : '';
    const d = await fetchJson(
      `https://api.themoviedb.org/3/search/${mediaType}?api_key=${key}&query=${encodeURIComponent(title)}${yr}`,
      {},
      6000
    );
    const pick = (d.results ?? [])[0];
    if (!pick?.id) return null;
    return {
      tmdbId: Number(pick.id),
      poster: pick.poster_path ? `https://image.tmdb.org/t/p/w500${pick.poster_path}` : null,
      backdrop: pick.backdrop_path ? `https://image.tmdb.org/t/p/w1280${pick.backdrop_path}` : null,
      rating: typeof pick.vote_average === 'number' && pick.vote_average > 0 ? Number(pick.vote_average.toFixed(1)) : null,
      year: String(pick.release_date || pick.first_air_date || year || '').slice(0, 4),
    };
  } catch {
    return null;
  }
}

export function getCachedAiPayload<T>(cacheKey: string, maxAgeMs = 7 * 24 * 3600_000): T | null {
  try {
    const row = getDb().prepare(`SELECT payload_json, updated_at FROM ai_cache WHERE cache_key = ?`).get(cacheKey) as
      | { payload_json: string; updated_at: number }
      | undefined;
    if (row && Date.now() - row.updated_at < maxAgeMs) {
      return JSON.parse(row.payload_json) as T;
    }
  } catch {}
  return null;
}

function saveAiCache(cacheKey: string, payload: any) {
  try {
    getDb()
      .prepare(`INSERT OR REPLACE INTO ai_cache (cache_key, payload_json, updated_at) VALUES (?, ?, ?)`)
      .run(cacheKey, JSON.stringify(payload), Date.now());
  } catch {}
}

export async function synthesizeTitleResearch(opts: {
  title: string;
  year: string;
  mediaType: 'movie' | 'tv';
  overview: string;
  genres: string[];
  imdb?: string;
  rt?: string;
  metacritic?: string;
  awards?: string;
  tier?: AiModelTier;
  force?: boolean;
}): Promise<TitleSynthesis> {
  const tier = opts.tier ?? 'neon-xhigh';
  const cacheKey = `title:${opts.mediaType}:${opts.title.toLowerCase()}:${opts.year}`;
  if (!opts.force) {
    const hit = getCachedAiPayload<TitleSynthesis>(cacheKey);
    if (hit) return hit;
  }

  const taste = getTasteContextSummary();
  const prompt = [
    `You are an elite film/TV critic and technical AV concierge inside the MediaHub app.`,
    `Do not call any tools or inspect files. Respond ONLY with a single valid JSON object (no markdown outside JSON).`,
    `Title: "${opts.title}" (${opts.year || 'unknown'}, ${opts.mediaType.toUpperCase()})`,
    `Genres: ${opts.genres.join(', ') || 'n/a'}`,
    `Overview: ${opts.overview.slice(0, 450)}`,
    `Known Ratings: IMDb=${opts.imdb || 'n/a'}, RottenTomatoes=${opts.rt || 'n/a'}, Metacritic=${opts.metacritic || 'n/a'}, Awards=${opts.awards || 'none'}`,
    `User Taste Context: ${taste}`,
    `Return strict JSON with keys:`,
    `{`,
    `  "verdict": "Essential Watch" | "Strong Recommend" | "Worth a Watch" | "Mixed / Niche" | "Skip",`,
    `  "headline": "Sharp 1-sentence critic synthesis (max 140 chars)",`,
    `  "scoreSummary": "1-sentence synthesis reconciling IMDb, RT, Metacritic & audience buzz",`,
    `  "pros": ["3 concise specific strengths (no spoilers)"],`,
    `  "caveats": ["2-3 honest criticisms or pacing/tone caveats"],`,
    `  "viewingAdvice": "Concrete 1-sentence quality/audio recommendation for 4K OLED + Sonos Beam (e.g. worth 4K HDR REMUX vs 1080p WEB-DL)",`,
    `  "tasteFit": "1-2 sentences tying specifically to the user's library/watch history",`,
    `  "recommendations": [{"title":"...", "year":"YYYY", "mediaType":"movie"|"tv", "reason":"short hook"}] (exactly 3 deep-cut picks)`,
    `}`,
  ].join('\n');

  const { data, model } = await runAgyJson(prompt, tier, 140000);
  const rawRecs: any[] = Array.isArray(data.recommendations) ? data.recommendations.slice(0, 4) : [];
  const recs = await Promise.all(
    rawRecs.map(async (r) => {
      const mt: 'movie' | 'tv' = r.mediaType === 'tv' ? 'tv' : 'movie';
      const resolved = await resolveTmdbCardQuick(String(r.title || ''), mt, r.year ? String(r.year) : undefined);
      return {
        title: String(r.title || 'Untitled'),
        year: resolved?.year || (r.year ? String(r.year) : ''),
        mediaType: mt,
        reason: String(r.reason || ''),
        tmdbId: resolved?.tmdbId,
        poster: resolved?.poster ?? null,
      };
    })
  );

  const result: TitleSynthesis = {
    model,
    generatedAt: Date.now(),
    verdict: String(data.verdict || 'Worth a Watch'),
    headline: String(data.headline || ''),
    scoreSummary: String(data.scoreSummary || ''),
    pros: Array.isArray(data.pros) ? data.pros.map(String).slice(0, 4) : [],
    caveats: Array.isArray(data.caveats) ? data.caveats.map(String).slice(0, 4) : [],
    viewingAdvice: String(data.viewingAdvice || ''),
    tasteFit: String(data.tasteFit || ''),
    recommendations: recs,
  };
  saveAiCache(cacheKey, result);
  return result;
}

let conciergeInFlight: Promise<ConciergeBrief> | null = null;

export function getCachedConcierge(): ConciergeBrief | null {
  return getCachedAiPayload<ConciergeBrief>('concierge:home', 18 * 3600_000);
}

export async function generateHomeConcierge(opts: { tier?: AiModelTier; force?: boolean } = {}): Promise<ConciergeBrief> {
  if (!opts.force) {
    const hit = getCachedConcierge();
    if (hit) return hit;
  }
  if (conciergeInFlight) return conciergeInFlight;

  conciergeInFlight = (async () => {
    const tier = opts.tier ?? 'neon-xhigh';
    const taste = getTasteContextSummary();
    const osLabel = IS_WINDOWS ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux';
    const prompt = [
      `You are Antigravity's embedded MediaHub Cinema Concierge running directly inside the native ${osLabel} MediaHub app.`,
      `Do not call any tools or read files. Respond ONLY with a single valid JSON object.`,
      `User Context: ${taste}`,
      `Today's Date: ${new Date().toISOString().slice(0, 10)}.`,
      `Curate 6 high-signal movies or TV series across Netflix, HBO Max, Apple TV+, Disney+, Prime Video, or theatrical releases (2022–2026) that fit the user's taste — EXCLUDE titles already in their library.`,
      `Return strict JSON:`,
      `{`,
      `  "greeting": "Short punchy 4-7 word opener",`,
      `  "summary": "1-sentence analysis of the user's current watching arc",`,
      `  "tasteProfile": ["3-4 tight 2-3 word vibe tags"],`,
      `  "picks": [{"title":"...", "year":"YYYY", "mediaType":"movie"|"tv", "provider":"Netflix|HBO Max|Apple TV+|Prime Video|Disney+|Theaters", "reason":"sharp 1-sentence reason", "matchScore":95}],`,
      `  "actionNotes": ["2 concise actionable notes about shows in progress or library tips"]`,
      `}`,
    ].join('\n');

    const { data, model } = await runAgyJson(prompt, tier, 140000);
    const rawPicks: any[] = Array.isArray(data.picks) ? data.picks.slice(0, 6) : [];
    const picks = await Promise.all(
      rawPicks.map(async (p) => {
        const mt: 'movie' | 'tv' = p.mediaType === 'tv' ? 'tv' : 'movie';
        const resolved = await resolveTmdbCardQuick(String(p.title || ''), mt, p.year ? String(p.year) : undefined);
        return {
          title: String(p.title || 'Untitled'),
          year: resolved?.year || String(p.year || ''),
          mediaType: mt,
          provider: String(p.provider || ''),
          reason: String(p.reason || ''),
          matchScore: Math.min(99, Math.max(70, Number(p.matchScore || 92))),
          tmdbId: resolved?.tmdbId,
          poster: resolved?.poster ?? null,
          backdrop: resolved?.backdrop ?? null,
          rating: resolved?.rating ?? null,
        };
      })
    );

    const brief: ConciergeBrief = {
      model,
      generatedAt: Date.now(),
      greeting: String(data.greeting || 'Curated for Your Screen'),
      summary: String(data.summary || ''),
      tasteProfile: Array.isArray(data.tasteProfile) ? data.tasteProfile.map(String).slice(0, 5) : [],
      picks: picks.filter((p) => p.tmdbId),
      actionNotes: Array.isArray(data.actionNotes) ? data.actionNotes.map(String).slice(0, 3) : [],
    };
    saveAiCache('concierge:home', brief);
    return brief;
  })();

  try {
    return await conciergeInFlight;
  } finally {
    conciergeInFlight = null;
  }
}

export async function askAiDiscovery(query: string, tier: AiModelTier = 'neon-xhigh') {
  const taste = getTasteContextSummary();
  const prompt = [
    `You are Antigravity Cinema Search inside MediaHub.`,
    `Do not call any tools or read files. Respond ONLY with a single valid JSON object.`,
    `User Request: "${query}"`,
    `User Taste Context: ${taste}`,
    `Return strict JSON with keys:`,
    `{`,
    `  "answer": "Concise 1-2 sentence direct answer/curation summary",`,
    `  "picks": [{"title":"...", "year":"YYYY", "mediaType":"movie"|"tv", "provider":"Netflix|HBO Max|Apple TV+|etc", "reason":"sharp 1-sentence reason"}] (6 to 10 real titles matching the request)`,
    `}`,
  ].join('\n');

  const { data, model } = await runAgyJson(prompt, tier, 140000);
  const rawPicks: any[] = Array.isArray(data.picks) ? data.picks.slice(0, 10) : [];
  const items = (
    await Promise.all(
      rawPicks.map(async (p) => {
        const mt: 'movie' | 'tv' = p.mediaType === 'tv' ? 'tv' : 'movie';
        const resolved = await resolveTmdbCardQuick(String(p.title || ''), mt, p.year ? String(p.year) : undefined);
        if (!resolved?.tmdbId) return null;
        return {
          id: `${mt}-${resolved.tmdbId}`,
          tmdbId: resolved.tmdbId,
          mediaType: mt,
          title: String(p.title || 'Untitled'),
          subtitle: [p.provider, resolved.year].filter(Boolean).join(' · ') || resolved.year,
          year: resolved.year,
          overview: String(p.reason || ''),
          rating: resolved.rating,
          poster: resolved.poster,
          backdrop: resolved.backdrop,
          query: `${p.title} ${resolved.year}`.trim(),
        };
      })
    )
  ).filter(Boolean);

  return { model, answer: String(data.answer || ''), items };
}

export async function adjudicateBestRelease(opts: {
  title: string;
  mediaType: string;
  profile: string;
  releases: Array<{ guid: string; title: string; indexer: string; sizeHuman: string; seeders: number }>;
  tier?: AiModelTier;
}) {
  const top = opts.releases.slice(0, 15);
  if (top.length === 0) throw new Error('No releases to adjudicate');
  const tier = opts.tier ?? 'neon-xhigh';
  const prompt = [
    `You are a veteran A/V release engineer selecting the single cleanest encode for ${getDisplayContext()}.`,
    `Do not call any tools. Respond ONLY with a single valid JSON object.`,
    `Target Title: "${opts.title}" (${opts.mediaType})`,
    `Preferred Quality Profile: ${opts.profile} (uhd_4k_hdr = prefer 4K HDR/DV 8–22GB; balanced_1080p = prefer crisp 1080p WEB-DL/BluRay 1.5–8GB; compact_hevc = prefer clean 1080p/720p HEVC <=3.5GB).`,
    `Avoid CAM/TS, hardcoded foreign subs, sketchy fake-HDR re-encodes, and dead low-seeder torrents unless no healthy option exists.`,
    `Candidates:`,
    ...top.map((r, i) => `${i}. [${r.seeders} seeders | ${r.sizeHuman} | ${r.indexer}] ${r.title}`),
    `Return strict JSON: {"bestIndex": <0..${top.length - 1}>, "reason": "Sharp 1-2 sentence technical rationale explaining why this encode beats the others", "warnings": "Optional caveat or empty string"}`,
  ].join('\n');

  const { data, model } = await runAgyJson(prompt, tier, 120000);
  const idx = Math.min(top.length - 1, Math.max(0, Number(data.bestIndex ?? 0) || 0));
  return {
    model,
    bestIndex: idx,
    picked: top[idx],
    reason: String(data.reason || 'Best balance of bitrate, codec transparency, and swarm health.'),
    warnings: String(data.warnings || ''),
  };
}

export async function generateSpoilerFreeRecap(opts: {
  showTitle: string;
  seasonNum: number;
  upToEpisode: number;
  episodes: Array<{ episodeNumber: number; name: string; overview: string }>;
  tier?: AiModelTier;
  force?: boolean;
}) {
  const cacheKey = `recap:${opts.showTitle.toLowerCase()}:s${opts.seasonNum}:e${opts.upToEpisode}`;
  if (!opts.force) {
    const hit = getCachedAiPayload<any>(cacheKey);
    if (hit) return hit;
  }
  const tier = opts.tier ?? 'neon-xhigh';
  const watchedList = opts.episodes
    .filter((e) => e.episodeNumber <= opts.upToEpisode)
    .map((e) => `E${e.episodeNumber} "${e.name}": ${e.overview || '(no synopsis)'}`)
    .join('\n');

  const prompt = [
    `You are MediaHub's spoiler-free "Previously On..." TV narrator.`,
    `Do not call any tools. Respond ONLY with a single valid JSON object.`,
    `Show: "${opts.showTitle}" — Season ${opts.seasonNum}, Episodes 1 through ${opts.upToEpisode}.`,
    `STRICT RULE: NEVER reveal or hint at ANY plot events from Episode ${opts.upToEpisode + 1} or later!`,
    `Episode Synopses Watched So Far:`,
    watchedList || `(Recap Season ${opts.seasonNum} Episodes 1–${opts.upToEpisode} strictly without spoiling E${opts.upToEpisode + 1}+.)`,
    `Return strict JSON:`,
    `{"title":"Previously on ${opts.showTitle} (S${String(opts.seasonNum).padStart(2, '0')}E01–E${String(opts.upToEpisode).padStart(2, '0')})", "bullets":["4 crisp, vivid plot beats reminding the viewer of key threads & character tensions"], "watchForNext":"1 spoiler-free sentence setting up the cliffhanger/question heading into Episode ${opts.upToEpisode + 1}"}`,
  ].join('\n');

  const { data, model } = await runAgyJson(prompt, tier, 120000);
  const result = {
    model,
    generatedAt: Date.now(),
    title: String(data.title || `Previously on ${opts.showTitle}`),
    bullets: Array.isArray(data.bullets) ? data.bullets.map(String).slice(0, 5) : [],
    watchForNext: String(data.watchForNext || ''),
  };
  saveAiCache(cacheKey, result);
  return result;
}

export function getAiCapabilitiesStatus() {
  return {
    available: Boolean(resolveAgy()),
    defaultModel: MODEL_MAP['neon-xhigh'],
    models: [
      { id: 'neon-xhigh', label: 'Gemini 4 Neon (XHigh)', model: MODEL_MAP['neon-xhigh'] },
      { id: 'neon-high', label: 'Gemini 4 Neon (High)', model: MODEL_MAP['neon-high'] },
      { id: 'flash', label: 'Gemini 3.8 Flash (Fast)', model: MODEL_MAP.flash },
    ],
    conciergeCached: Boolean(getCachedConcierge()),
  };
}
