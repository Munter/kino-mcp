import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { KinoApiError, type KinoClient } from './kino-client.ts';
import { possiblyIncomplete, todayInDenmark, weekday } from './dates.ts';
import {
  applyPreferencesUpdate,
  isEmpty,
  type Preferences,
  preferencesUpdateShape,
  rankShows,
} from './preferences.ts';
import { formatShows } from './showtimes.ts';
import { type PrivacyOptions, privacyText } from './privacy.ts';
import type { Store } from './store.ts';

export { todayInDenmark } from './dates.ts';

const DEFAULT_LIMIT = 40;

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
      description: 'Cinemas in a region, with the cinemaId used by get_showtimes and update_preferences.',
      inputSchema: { region: regionArg.optional() },
      annotations: readOnly,
    },
    guarded(async ({ region }, extra) => {
      const prefs = prefsFor(extra);
      const cinemas = await kino.getCinemas([resolveRegion(region, prefs)]);
      const mark = (cinemaId: number, name: string, list: { cinemaId: number; name: string }[] | undefined) =>
        list?.some(
          (c) => c.cinemaId === cinemaId || c.name.localeCompare(name, 'da', { sensitivity: 'base' }) === 0,
        ) || undefined;
      return json(
        cinemas.map((c) => ({
          cinemaId: c.firmId,
          name: c.name,
          favourite: mark(c.firmId, c.name, prefs?.favouriteCinemas),
          excluded: mark(c.firmId, c.name, prefs?.excludedCinemas),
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
        'groupBy "movie" (default) answers "what can I see" compactly: each movie with its cinemas and ' +
        'times. groupBy "show" gives one row per screening. With a saved profile, excluded cinemas are ' +
        'hidden and results are ranked: favourite cinemas first, then preferred tags, then time. ' +
        'Times are Danish local time. If the response has possiblyIncomplete, the programme for that ' +
        'date is probably not fully published yet: tell the user rather than presenting the list as ' +
        'complete. Ticket links are left out unless includeTicketLinks is set; use get_ticket_link for one show.',
      inputSchema: {
        region: regionArg.optional(),
        date: isoDate.optional(),
        movieId: z.string().min(1).optional().describe('movieId from search_movies'),
        cinemaId: z.number().int().optional().describe('cinemaId from list_cinemas'),
        groupBy: z.enum(['movie', 'show']).default('movie'),
        sort: z
          .enum(['relevance', 'time'])
          .default('relevance')
          .describe('relevance uses the saved profile; time is chronological. Same thing without a profile.'),
        onlyFavourites: z.boolean().default(false).describe('Only shows at favourite cinemas'),
        includeExcluded: z.boolean().default(false).describe('Also show excluded cinemas'),
        includeTicketLinks: z.boolean().default(false).describe('Add each show\'s ticket URL (long)'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .default(DEFAULT_LIMIT)
          .describe('Maximum movies (groupBy movie) or shows (groupBy show)'),
      },
      annotations: readOnly,
    },
    guarded(async (args, extra) => {
      const prefs = prefsFor(extra);
      const region = resolveRegion(args.region, prefs);
      const today = todayInDenmark();
      const date = args.date ?? today;
      if (args.onlyFavourites && !prefs?.favouriteCinemas?.length) {
        throw new UserError('No favourite cinemas saved. Add some with update_preferences first.');
      }
      const shows = await kino.getShows({ locations: [region], date, movieId: args.movieId, firmId: args.cinemaId });
      const ranked = rankShows(shows, prefs, {
        sort: args.sort,
        onlyFavourites: args.onlyFavourites,
        includeExcluded: args.includeExcluded,
      });
      const incomplete = possiblyIncomplete(date, today);
      return json({
        region,
        date,
        weekday: weekday(date),
        possiblyIncomplete: incomplete || undefined,
        note: incomplete
          ? 'Danish cinemas publish showtimes a week at a time (Thursday to Wednesday). This date is ' +
            'past the current week, so the programme is probably not complete yet.'
          : undefined,
        profileApplied: prefs !== null,
        totalShows: shows.length,
        afterFilters: ranked.length,
        ...formatShows(ranked, prefs, {
          groupBy: args.groupBy,
          includeTicketLinks: args.includeTicketLinks,
          limit: args.limit,
        }),
      });
    }),
  );

  server.registerTool(
    'get_ticket_link',
    {
      title: 'Ticket link',
      description:
        'The ticket purchase page for one screening, on the cinema\'s own booking site. The user ' +
        'picks seats and pays there; this service cannot buy tickets.',
      inputSchema: {
        showId: z.number().int().describe('showId from get_showtimes'),
        cinemaId: z.number().int().describe('cinemaId of that show, from get_showtimes'),
      },
      annotations: readOnly,
    },
    guarded(async ({ showId, cinemaId }) => {
      const show = await kino.getShow(showId, cinemaId);
      if (!show) {
        throw new UserError('Show not found. It may have started, been cancelled, or the cinemaId may not match.');
      }
      if (!show.ticketSaleUrl) throw new UserError('This show has no online ticket sale.');
      return json({
        showId: show.id,
        movie: show.movieTitle,
        cinema: show.theaterName,
        start: show.showStart,
        weekday: weekday(show.showStart.slice(0, 10)),
        tickets: show.ticketSaleUrl,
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
    'update_preferences',
    {
      title: 'Update preferences',
      description:
        'Change the saved cinema profile. Only the fields given change; everything else is kept. ' +
        'Use addFavouriteCinemas / removeFavouriteCinemas for single cinemas, favouriteCinemas to ' +
        'reorder the whole list. Use find_region and list_cinemas for exact region names and cinema ' +
        'ids. Only save what the user asked to have remembered. Returns the full saved profile.',
      inputSchema: preferencesUpdateShape,
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    guarded((args, extra) => {
      const userId = requireUser(extra);
      const updated = applyPreferencesUpdate(store.getPreferences(userId), args);
      if (isEmpty(updated)) {
        store.clearPreferences(userId);
        return json({ saved: {} });
      }
      store.setPreferences(userId, updated);
      return json({ saved: updated });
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
