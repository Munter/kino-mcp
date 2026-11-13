import { z } from 'zod';
import type { Show } from './kino-client.ts';

const cinemaRef = z.object({
  cinemaId: z.number().int().describe('cinemaId from list_cinemas'),
  name: z.string().min(1).max(100).describe('Cinema name from list_cinemas'),
});

export const preferencesShape = {
  region: z
    .string()
    .min(1)
    .max(100)
    .optional()
    .describe('Default region, exactly as returned by find_region. Used when a tool call names no region.'),
  favouriteCinemas: z
    .array(cinemaRef)
    .max(30)
    .optional()
    .describe('Preferred cinemas, most preferred first.'),
  excludedCinemas: z.array(cinemaRef).max(50).optional().describe('Cinemas to hide from showtimes.'),
  preferredTags: z
    .array(z.string().min(1).max(50))
    .max(20)
    .optional()
    .describe('Version tags to rank higher, e.g. "Original tale", "Dansk tekst", "Engelsk tekst", "IMAX". Most preferred first.'),
};

export const preferencesSchema = z.object(preferencesShape).strict();

export type Preferences = z.infer<typeof preferencesSchema>;
export type CinemaRef = z.infer<typeof cinemaRef>;

export function parseStoredPreferences(json: string): Preferences {
  return preferencesSchema.parse(JSON.parse(json));
}

// Shows carry the cinema's name (theaterName) but not the cinemaId that list_cinemas returns,
// so cinemas are matched on name. Stored refs keep the id too, for get_showtimes filtering.
function sameName(a: string, b: string): boolean {
  return a.localeCompare(b, 'da', { sensitivity: 'base' }) === 0;
}

export function isExcluded(show: Show, prefs: Preferences): boolean {
  return (prefs.excludedCinemas ?? []).some((c) => sameName(c.name, show.theaterName));
}

/** 0-based position in favouriteCinemas, or undefined if the show's cinema is not a favourite. */
export function favouriteRank(show: Show, prefs: Preferences): number | undefined {
  const i = (prefs.favouriteCinemas ?? []).findIndex((c) => sameName(c.name, show.theaterName));
  return i === -1 ? undefined : i;
}

export function matchedTags(show: Show, prefs: Preferences): string[] {
  const tags = show.versionTags?.map((t) => t.tag) ?? [];
  return (prefs.preferredTags ?? []).filter((p) => tags.some((t) => sameName(t, p)));
}

export interface RankOptions {
  sort: 'relevance' | 'time';
  onlyFavourites: boolean;
  includeExcluded: boolean;
}

/**
 * Filters and orders shows by a profile. Relevance: favourite cinemas first in the user's
 * order, then by how many preferred tags match, then by start time.
 */
export function rankShows(shows: Show[], prefs: Preferences | null, opts: RankOptions): Show[] {
  const byTime = (a: Show, b: Show) => a.showStart.localeCompare(b.showStart);
  if (!prefs) return [...shows].sort(byTime);

  let result = shows;
  if (!opts.includeExcluded) result = result.filter((s) => !isExcluded(s, prefs));
  if (opts.onlyFavourites) result = result.filter((s) => favouriteRank(s, prefs) !== undefined);
  if (opts.sort === 'time') return [...result].sort(byTime);

  const fav = (s: Show) => favouriteRank(s, prefs) ?? Number.MAX_SAFE_INTEGER;
  return [...result].sort(
    (a, b) => fav(a) - fav(b) || matchedTags(b, prefs).length - matchedTags(a, prefs).length || byTime(a, b),
  );
}
