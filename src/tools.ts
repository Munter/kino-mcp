import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { KinoApiError, type KinoClient, type Show } from './kino-client.ts';
import {
  favouriteRank,
  isExcluded,
  matchedTags,
  type Preferences,
  preferencesSchema,
  preferencesShape,
  rankShows,
} from './preferences.ts';
import { type PrivacyOptions, privacyText } from './privacy.ts';
import type { Store } from './store.ts';

const TIME_ZONE = 'Europe/Copenhagen';
const DEFAULT_SHOW_LIMIT = 60;

/** Today's date as YYYY-MM-DD in Danish time, which is what the API's dates mean. */
export function todayInDenmark(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE }).format(now);
}

/** Where profile data lives and how a request maps to a user. */
export interface Profiles {
  store: Store;
  /** The user a request acts for: from the OAuth token over HTTP, a fixed local user over stdio. */
  userId(authInfo: AuthInfo | undefined): string | undefined;
  privacy?: PrivacyOptions;
}

class UserError extends Error {}

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .describe('Date as YYYY-MM-DD (Danish local date). Defaults to today.');

const regionArg = z
  .string()
  .min(1)
  .describe('Region name exactly as returned by find_region, e.g. "Storkøbenhavn". Defaults to the saved region.');

function json(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function text(value: string): CallToolResult {
  return { content: [{ type: 'text', text: value }] };
}

function failure(err: unknown): CallToolResult {
  // Messages only; tool arguments are never logged or echoed back from here.
  const message =
    err instanceof UserError
      ? err.message
      : err instanceof KinoApiError
        ? `kino API error: ${err.message}`
        : `Request failed: ${err instanceof Error ? err.message : String(err)}`;
  return { isError: true, content: [{ type: 'text', text: message }] };
}

type Extra = { authInfo?: AuthInfo };

/** For tools without an input schema, which the SDK calls with only the request context. */
function guardedNoArgs(fn: (extra: Extra) => Promise<CallToolResult> | CallToolResult) {
  return async (extra: Extra): Promise<CallToolResult> => {
    try {
      return await fn(extra);
    } catch (err) {
      return failure(err);
    }
  };
}

function guarded<A>(fn: (args: A, extra: Extra) => Promise<CallToolResult> | CallToolResult) {
  return async (args: A, extra: Extra): Promise<CallToolResult> => {
    try {
      return await fn(args, extra);
    } catch (err) {
      return failure(err);
    }
  };
}

export function compactShow(show: Show, prefs: Preferences | null) {
  const matches = prefs ? matchedTags(show, prefs) : [];
  return {
    showId: show.id,
    start: show.showStart,
    movie: show.movieTitle,
    movieId: show.movieMainVersionId,
    cinema: show.theaterName,
    favourite: prefs && favouriteRank(show, prefs) !== undefined ? true : undefined,
    excluded: prefs && isExcluded(show, prefs) ? true : undefined,
    screen: show.screenName || undefined,
    type: show.showType || undefined,
    tags: show.versionTags?.map((t) => t.tag).filter(Boolean) ?? [],
    preferredTags: matches.length ? matches : undefined,
    tickets: show.ticketSaleUrl || undefined,
  };
}

const readOnly = { readOnlyHint: true, openWorldHint: true } as const;

export function registerTools(server: McpServer, kino: KinoClient, profiles?: Profiles): void {
  // Preferences for the calling user, or null when anonymous or none saved.
  const prefsFor = (extra: Extra): Preferences | null => {
    const userId = profiles?.userId(extra.authInfo);
    return userId ? profiles!.store.getPreferences(userId) : null;
  };

  const resolveRegion = (region: string | undefined, prefs: Preferences | null): string => {
    const resolved = region ?? prefs?.region;
    if (!resolved) {
      throw new UserError('No region given and no default region saved. Use find_region, then pass region.');
    }
    return resolved;
  };

  server.registerTool(
    'search_movies',
    {
      title: 'Search movies',
      description:
        'Search kino.dk movies by title. Returns movieId values used by the other tools. ' +
        'Includes past and upcoming titles, not only those currently showing.',
      inputSchema: {
        query: z.string().min(1).describe('Title or part of a title'),
        limit: z.number().int().min(1).max(50).default(10),
      },
      annotations: readOnly,
    },
    guarded(async ({ query, limit }) => {
      const movies = await kino.searchMovies(query, limit);
      return json(
        movies.map((m) => ({
          movieId: m.mainVersionId,
          title: m.title,
          originalTitle: m.titleOriginal || undefined,
          premiere: m.premiere?.slice(0, 10),
          lengthMinutes: m.lengthInMinutes || undefined,
        })),
      );
    }),
  );

  server.registerTool(
    'get_movie',
    {
      title: 'Movie details',
      description: 'Details for one movie: synopsis, length, genres, age rating, languages, user rating.',
      inputSchema: { movieId: z.string().min(1).describe('movieId from search_movies') },
      annotations: readOnly,
    },
    guarded(async ({ movieId }) => {
      const movie = await kino.getMovie(movieId);
      if (!movie) throw new UserError(`No movie with id ${movieId}`);
      return json({
        movieId: movie.mainVersionId,
        title: movie.title,
        originalTitle: movie.titleOriginal || undefined,
        premiere: movie.premiere?.slice(0, 10),
        lengthMinutes: movie.lengthInMinutes || undefined,
        ageRating: movie.rating || undefined,
        genres: movie.genres ?? [],
        languages: movie.languages ?? [],
        nationalities: movie.nationalities ?? [],
        userRating: movie.userRatingNum ? { avg: movie.userRatingAvg, count: movie.userRatingNum } : undefined,
        synopsis: [movie.synopsisIngress, movie.synopsisBodyText].filter(Boolean).join('\n\n') || undefined,
      });
    }),
  );

  server.registerTool(
    'find_region',
    {
      title: 'Find region',
      description:
        'Look up kino.dk region names (e.g. "Storkøbenhavn", "Aarhus"). Showtimes and cinema lists are ' +
        'filtered by these exact names, so resolve a city or area through this tool first.',
      inputSchema: { query: z.string().min(1).describe('City or area name, or part of it') },
      annotations: readOnly,
    },
    guarded(async ({ query }) => json(await kino.searchLocations(query))),
  );

  server.registerTool(
    'list_cinemas',
    {
      title: 'List cinemas',
      description: 'Cinemas in a region, with the cinemaId used by get_showtimes and set_preferences.',
      inputSchema: { region: regionArg.optional() },
      annotations: readOnly,
    },
    guarded(async ({ region }, extra) => {
      const prefs = prefsFor(extra);
      const cinemas = await kino.getCinemas([resolveRegion(region, prefs)]);
      const mark = (name: string, list: { name: string }[] | undefined) =>
        list?.some((c) => c.name.localeCompare(name, 'da', { sensitivity: 'base' }) === 0) || undefined;
      return json(
        cinemas.map((c) => ({
          cinemaId: c.firmId,
          name: c.name,
          favourite: mark(c.name, prefs?.favouriteCinemas),
          excluded: mark(c.name, prefs?.excludedCinemas),
        })),
      );
    }),
  );

  server.registerTool(
    'get_show_dates',
    {
      title: 'Show dates for a movie',
      description: 'Dates on which a movie has screenings in a region.',
      inputSchema: {
        movieId: z.string().min(1).describe('movieId from search_movies'),
        region: regionArg.optional(),
      },
      annotations: readOnly,
    },
    guarded(async ({ movieId, region }, extra) =>
      json(await kino.getShowDates(movieId, [resolveRegion(region, prefsFor(extra))])),
    ),
  );

  server.registerTool(
    'get_showtimes',
    {
      title: 'Showtimes',
      description:
        'Upcoming screenings on one date in a region, optionally for one movie and/or one cinema. ' +
        'With a saved profile, excluded cinemas are hidden and results are ranked: favourite cinemas ' +
        'first, then shows matching preferred tags, then by time. Start times are Danish local time.',
      inputSchema: {
        region: regionArg.optional(),
        date: isoDate.optional(),
        movieId: z.string().min(1).optional().describe('movieId from search_movies'),
        cinemaId: z.number().int().optional().describe('cinemaId from list_cinemas'),
        sort: z
          .enum(['relevance', 'time'])
          .default('relevance')
          .describe('relevance uses the saved profile; time is chronological. Same thing without a profile.'),
        onlyFavourites: z.boolean().default(false).describe('Only shows at favourite cinemas'),
        includeExcluded: z.boolean().default(false).describe('Also show excluded cinemas'),
        limit: z.number().int().min(1).max(500).default(DEFAULT_SHOW_LIMIT),
      },
      annotations: readOnly,
    },
    guarded(async (args, extra) => {
      const prefs = prefsFor(extra);
      const region = resolveRegion(args.region, prefs);
      const date = args.date ?? todayInDenmark();
      const shows = await kino.getShows({ locations: [region], date, movieId: args.movieId, firmId: args.cinemaId });
      const ranked = rankShows(shows, prefs, {
        sort: args.sort,
        onlyFavourites: args.onlyFavourites,
        includeExcluded: args.includeExcluded,
      });
      return json({
        region,
        date,
        profileApplied: prefs !== null,
        totalShows: shows.length,
        afterFilters: ranked.length,
        shows: ranked.slice(0, args.limit).map((s) => compactShow(s, prefs)),
      });
    }),
  );

  if (!profiles) return;
  const { store } = profiles;

  const requireUser = (extra: Extra): string => {
    const userId = profiles.userId(extra.authInfo);
    if (!userId || !store.userExists(userId)) throw new UserError('Not signed in.');
    return userId;
  };

  server.registerTool(
    'get_preferences',
    {
      title: 'Get preferences',
      description: 'The saved cinema profile: default region, favourite and excluded cinemas, preferred tags.',
      annotations: { readOnlyHint: true },
    },
    guardedNoArgs((extra) => json(store.getPreferences(requireUser(extra)) ?? {})),
  );

  server.registerTool(
    'set_preferences',
    {
      title: 'Save preferences',
      description:
        'Replace the saved cinema profile. Send the complete profile: omitted fields are cleared, so ' +
        'call get_preferences first when changing one part. Use find_region and list_cinemas for exact ' +
        'region names and cinema ids. Saving an empty object clears the profile. ' +
        'Only save what the user asked to have remembered.',
      inputSchema: preferencesShape,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    guarded((args, extra) => {
      const userId = requireUser(extra);
      const prefs = preferencesSchema.parse(args);
      if (Object.values(prefs).every((v) => v === undefined || (Array.isArray(v) && v.length === 0))) {
        store.clearPreferences(userId);
        return text('Preferences cleared.');
      }
      store.setPreferences(userId, prefs);
      return json({ saved: prefs });
    }),
  );

  server.registerTool(
    'get_my_data',
    {
      title: 'Show my stored data',
      description: 'Everything kino-mcp stores about the signed-in user, as a complete export.',
      annotations: { readOnlyHint: true },
    },
    guardedNoArgs((extra) => json(store.exportUser(requireUser(extra)))),
  );

  server.registerTool(
    'delete_my_data',
    {
      title: 'Delete my account and data',
      description:
        'Permanently delete the signed-in account: preferences, passkeys and all sign-in sessions. ' +
        'Cannot be undone, and this connection stops working afterwards. Only call this when the user ' +
        'has explicitly asked to delete their account, and pass confirm: true.',
      inputSchema: {
        confirm: z.literal(true).describe('Must be true; confirms the user asked for deletion'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    guarded((_args, extra) => {
      store.deleteUser(requireUser(extra));
      return text(
        'Account and all its data deleted. The passkey in your password manager no longer works ' +
          'and can be removed there.',
      );
    }),
  );

  server.registerTool(
    'privacy_notice',
    {
      title: 'Privacy notice',
      description: 'What kino-mcp stores, why, for how long, and how to see or delete it.',
      annotations: { readOnlyHint: true },
    },
    guardedNoArgs(() => text(privacyText(profiles.privacy))),
  );
}
