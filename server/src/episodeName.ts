import path from 'path';

/**
 * How an episode number was found in a file name (COR-5):
 * - 'sxe'           Show.S01E02 / Show S01 E02 / a bare S01E02.mkv
 * - 'x'             Show 1x02
 * - 'season-folder' Show/Season 01/E02.mkv, Show/Season 01/02 - Title.mkv
 * - 'absolute'      [Group] Show - 105 [1080p], Show E105 (one running number, no season)
 * - 'date'          Show.2024.01.05 (daily shows; season = year, episode = MMDD)
 * Only 'sxe', 'x' and 'season-folder' say which season an episode belongs to, so only those are safe for
 * renaming into Season NN folders or for asking TMDB for an episode title.
 */
export type EpisodeKind = 'sxe' | 'x' | 'season-folder' | 'absolute' | 'date';

export interface EpisodeMatch {
  /** Show name as found in the file or folder names ('' when none was found). */
  show: string;
  year: string;
  season: number;
  episode: number;
  kind: EpisodeKind;
  /** YYYY-MM-DD for 'date' episodes. */
  airDate?: string;
}

/** Folder names that are library roots, never a show name. */
const ROOT_NAMES = new Set(['tv', 'tor', 'media', 'movies', 'downloads']);

const SITE_PREFIX = /^www\.[a-z0-9.-]+\s*-\s*/i;

function stripSitePrefix(name: string): string {
  return name.replace(SITE_PREFIX, '').trim();
}

/** "Show.Name.2019 -" -> { show: "Show Name", year: "2019" } (a year only between 1920 and next year + 1). */
function splitShowYear(raw: string): { show: string; year: string } {
  let show = raw
    .replace(/^\[[^\]]*\][\s._-]*/, '') // leading [Group] tag
    .replace(/[._]+/g, ' ')
    .replace(/[\s-]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  const maxYr = new Date().getFullYear() + 2;
  const yrMatch = show.match(/\((\d{4})\)/) ?? show.match(/\b((?:19|20)\d{2})\b/);
  const candYr = yrMatch ? parseInt(yrMatch[1], 10) : 0;
  const year = candYr >= 1920 && candYr <= maxYr ? String(candYr) : '';
  if (year) show = show.replace(new RegExp(`\\(?${year}\\)?`), '').replace(/\s+/g, ' ').replace(/[\s-]+$/, '').trim();
  return { show, year };
}

function folderShow(folder: string): { show: string; year: string } | null {
  if (!folder || ROOT_NAMES.has(folder.toLowerCase())) return null;
  const yr = folder.match(/\((\d{4})\)/);
  const show = folder.replace(/\(\d{4}\)/, '').replace(/\s+/g, ' ').trim();
  return show ? { show, year: yr ? yr[1] : '' } : null;
}

/**
 * Find the season and episode of a video file from its name and folders. `inTvFolder` is true for files
 * under the TV library: only there are the looser patterns (season folders, absolute numbers, dates) used,
 * so a movie called "Film - 2012" or "Film 2001.01.01" elsewhere is never taken for an episode.
 */
export function parseEpisodeName(filePath: string, opts: { inTvFolder?: boolean } = {}): EpisodeMatch | null {
  const base = stripSitePrefix(path.basename(filePath, path.extname(filePath)));
  const parent = stripSitePrefix(path.basename(path.dirname(filePath)));
  const grandParent = stripSitePrefix(path.basename(path.dirname(path.dirname(filePath))));
  const inTv = !!opts.inTvFolder;

  const seasonFolder = parent.match(/^(?:season|series|staffel|saison)[\s._-]*(\d{1,3})$/i) ?? parent.match(/^s(\d{1,2})$/i);
  // Show name from the folders: Show (Year)/Season 01/... or, inside TV, Show/<file>.
  const fromFolders = seasonFolder ? folderShow(grandParent) : inTv ? folderShow(parent) : null;

  const finish = (prefix: string, season: number, episode: number, kind: EpisodeKind, airDate?: string): EpisodeMatch => {
    const fromName = splitShowYear(prefix);
    // A Season NN folder inside a show folder names the show more reliably than a release file name.
    const useFolder = (seasonFolder && fromFolders) || (!fromName.show && fromFolders);
    const show = useFolder ? fromFolders!.show : fromName.show;
    const year = useFolder ? fromFolders!.year || fromName.year : fromName.year;
    return { show, year, season, episode, kind, ...(airDate ? { airDate } : {}) };
  };

  // S01E02, S01.E02, S01 E02; also a bare "S01E02 - Title" with nothing before it.
  const sxe = base.match(/(?:^|[.\s_\-[(])[Ss](\d{1,2})[\s._-]?[Ee](\d{1,3})(?!\d)/);
  if (sxe && sxe.index != null) {
    return finish(base.slice(0, sxe.index), parseInt(sxe[1], 10), parseInt(sxe[2], 10), 'sxe');
  }

  // 1x02 (never a resolution such as 1920x1080: at most two digits before the x and three after it).
  const nx = base.match(/(?:^|[.\s_\-[(])(\d{1,2})x(\d{2,3})(?!\d)/i);
  if (nx && nx.index != null) {
    return finish(base.slice(0, nx.index), parseInt(nx[1], 10), parseInt(nx[2], 10), 'x');
  }

  if (!inTv) return null;

  // Daily shows: Show.2024.01.05 / Show 2024-01-05.
  const date = base.match(/(?:^|[.\s_-])((?:19|20)\d{2})[.\s_-](0[1-9]|1[0-2])[.\s_-](0[1-9]|[12]\d|3[01])(?!\d)/);
  if (date && date.index != null) {
    const [, y, m, d] = date;
    return finish(base.slice(0, date.index), parseInt(y, 10), parseInt(m, 10) * 100 + parseInt(d, 10), 'date', `${y}-${m}-${d}`);
  }

  // Season NN/E02.mkv, Season NN/Episode 2.mkv, Season NN/02 - Title.mkv
  if (seasonFolder) {
    const ep = base.match(/^(?:e|ep|episode)[\s._-]*(\d{1,3})(?!\d)/i) ?? base.match(/^(\d{1,3})(?=$|[\s._-])/);
    if (ep) return finish('', parseInt(seasonFolder[1], 10), parseInt(ep[1], 10), 'season-folder');
  }

  // Absolute numbering: [Group] Show - 105 [1080p], Show - 05v2, Show E105, Show Episode 12.
  const abs =
    base.match(/^(.+?)[\s._]+-[\s._]+(\d{1,3})(?:v\d)?(?=$|[\s._[(])/) ??
    base.match(/^(.+?)[\s._-]+(?:e|ep|episode)[\s._]?(\d{1,3})(?!\d)/i);
  if (abs) {
    const episode = parseInt(abs[2], 10);
    if (episode > 0) return finish(abs[1], 1, episode, 'absolute');
  }
  return null;
}
