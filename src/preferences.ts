import { z } from 'zod';
import type { Show } from './kino-client.ts';

const MAX_FAVOURITES = 30;
const MAX_EXCLUDED = 50;
const MAX_TAGS = 20;

const cinemaRef = z.object({
  cinemaId: z.number().int().describe('cinemaId from list_cinemas'),
  name: z.string().min(1).max(100).describe('Cinema name from list_cinemas'),
});

const regionValue = z.string().min(1).max(100);
const tagsValue = z.array(z.string().min(1).max(50)).max(MAX_TAGS);

export const preferencesSchema = z
  .object({
    region: regionValue.optional(),
    favouriteCinemas: z.array(cinemaRef).max(MAX_FAVOURITES).optional(),
    excludedCinemas: z.array(cinemaRef).max(MAX_EXCLUDED).optional(),
    preferredTags: tagsValue.optional(),
  })
  .strict();

export type Preferences = z.infer<typeof preferencesSchema>;
export type CinemaRef = z.infer<typeof cinemaRef>;

export function parseStoredPreferences(json: string): Preferences {
  return preferencesSchema.parse(JSON.parse(json));
}

const cinemaKey = z
  .union([z.number().int(), z.string().min(1)])
  .describe('cinemaId or cinema name');

/**
 * Input of update_preferences. Every field is optional and only the fields given change, so
 * one edit cannot wipe the rest of the profile. It is a superset of the stored shape, so a
 * profile read with get_preferences can be written back unchanged.
 */
export const preferencesUpdateShape = {
  region: regionValue
    .nullable()
    .optional()
    .describe('Default region exactly as returned by find_region; null clears it.'),
  addFavouriteCinemas: z
    .array(
      cinemaRef.extend({
        position: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('1 = most preferred. Omit to add last. An existing favourite moves to this position.'),
      }),
    )
    .max(MAX_FAVOURITES)
    .optional()
    .describe('Cinemas to add to the favourites. Also removes them from the excluded list.'),
  removeFavouriteCinemas: z.array(cinemaKey).max(MAX_FAVOURITES).optional(),
  favouriteCinemas: z
    .array(cinemaRef)
    .max(MAX_FAVOURITES)
    .nullable()
    .optional()
    .describe('Replaces the whole favourites list in this order, for reordering; null clears it.'),
  excludeCinemas: z
    .array(cinemaRef)
    .max(MAX_EXCLUDED)
    .optional()
    .describe('Cinemas to hide from showtimes. Also removes them from the favourites.'),
  unexcludeCinemas: z.array(cinemaKey).max(MAX_EXCLUDED).optional(),
  excludedCinemas: z
    .array(cinemaRef)
    .max(MAX_EXCLUDED)
    .nullable()
    .optional()
    .describe('Replaces the whole excluded list; null clears it.'),
  preferredTags: tagsValue
    .nullable()
    .optional()
    .describe(
      'Replaces the preferred version tags, most preferred first, e.g. "Original tale", "Dansk tekst", ' +
        '"Engelsk tekst", "IMAX"; null clears them.',
    ),
  clearAll: z.literal(true).optional().describe('Clear the whole profile. Applied before the other fields.'),
};

const preferencesUpdateSchema = z.object(preferencesUpdateShape);
export type PreferencesUpdate = z.infer<typeof preferencesUpdateSchema>;

function sameName(a: string, b: string): boolean {
  return a.localeCompare(b, 'da', { sensitivity: 'base' }) === 0;
}

function refMatchesKey(ref: CinemaRef, key: number | string): boolean {
  return typeof key === 'number' ? ref.cinemaId === key : sameName(ref.name, key);
}

function sameCinema(a: CinemaRef, b: CinemaRef): boolean {
  return a.cinemaId === b.cinemaId || sameName(a.name, b.name);
}

/** Applies an update to a profile. Throws a ZodError if the result breaks the limits. */
export function applyPreferencesUpdate(current: Preferences | null, update: PreferencesUpdate): Preferences {
  const u = preferencesUpdateSchema.parse(update);
  const base: Preferences = u.clearAll ? {} : { ...(current ?? {}) };
  let favourites = [...(base.favouriteCinemas ?? [])];
  let excluded = [...(base.excludedCinemas ?? [])];

  if (u.region !== undefined) base.region = u.region ?? undefined;
  if (u.preferredTags !== undefined) base.preferredTags = u.preferredTags ?? undefined;
  if (u.favouriteCinemas !== undefined) favourites = [...(u.favouriteCinemas ?? [])];
  if (u.excludedCinemas !== undefined) excluded = [...(u.excludedCinemas ?? [])];

  for (const key of u.removeFavouriteCinemas ?? []) favourites = favourites.filter((c) => !refMatchesKey(c, key));
  for (const key of u.unexcludeCinemas ?? []) excluded = excluded.filter((c) => !refMatchesKey(c, key));

  for (const { position, ...ref } of u.addFavouriteCinemas ?? []) {
    favourites = favourites.filter((c) => !sameCinema(c, ref));
    excluded = excluded.filter((c) => !sameCinema(c, ref));
    const at = position === undefined ? favourites.length : Math.min(position - 1, favourites.length);
    favourites.splice(at, 0, ref);
  }
  for (const ref of u.excludeCinemas ?? []) {
    favourites = favourites.filter((c) => !sameCinema(c, ref));
    if (!excluded.some((c) => sameCinema(c, ref))) excluded.push(ref);
  }

  base.favouriteCinemas = favourites.length ? favourites : undefined;
  base.excludedCinemas = excluded.length ? excluded : undefined;
  if (base.preferredTags?.length === 0) base.preferredTags = undefined;

  const result = Object.fromEntries(Object.entries(base).filter(([, v]) => v !== undefined));
  return preferencesSchema.parse(result);
}

export function isEmpty(prefs: Preferences): boolean {
  return Object.keys(prefs).length === 0;
}

// A show's theaterId is the cinemaId list_cinemas returns. Match on it first; the name is the
// fallback in case kino.dk renumbers cinemas.
function showAtCinema(show: Show, ref: CinemaRef): boolean {
  return ref.cinemaId === show.theaterId || sameName(ref.name, show.theaterName);
}

export function isExcluded(show: Show, prefs: Preferences): boolean {
  return (prefs.excludedCinemas ?? []).some((c) => showAtCinema(show, c));
}

/** 0-based position in favouriteCinemas, or undefined if the show's cinema is not a favourite. */
export function favouriteRank(show: Show, prefs: Preferences): number | undefined {
  const i = (prefs.favouriteCinemas ?? []).findIndex((c) => showAtCinema(show, c));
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
