import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { KinoApiError, type KinoClient, type Show } from './kino-client.ts';

const TIME_ZONE = 'Europe/Copenhagen';

/** Today's date as YYYY-MM-DD in Danish time, which is what the API's dates mean. */
export function todayInDenmark(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE }).format(now);
}

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .describe('Date as YYYY-MM-DD (Danish local date). Defaults to today.');

const region = z
  .string()
  .min(1)
  .describe('Region name exactly as returned by find_region, e.g. "Storkøbenhavn".');

function json(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function failure(err: unknown): CallToolResult {
  const message =
    err instanceof KinoApiError
      ? `kino API error: ${err.message}`
      : `Request failed: ${err instanceof Error ? err.message : String(err)}`;
  return { isError: true, content: [{ type: 'text', text: message }] };
}

function guarded<A>(fn: (args: A) => Promise<CallToolResult>) {
  return async (args: A): Promise<CallToolResult> => {
    try {
      return await fn(args);
    } catch (err) {
      return failure(err);
    }
  };
}

export function compactShow(show: Show) {
  return {
    showId: show.id,
    start: show.showStart,
    movie: show.movieTitle,
    movieId: show.movieMainVersionId,
    cinema: show.theaterName,
    screen: show.screenName || undefined,
    type: show.showType || undefined,
    tags: show.versionTags?.map((t) => t.tag).filter(Boolean) ?? [],
    tickets: show.ticketSaleUrl || undefined,
  };
}

const readOnly = { readOnlyHint: true, openWorldHint: true } as const;

export function registerTools(server: McpServer, kino: KinoClient): void {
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
      if (!movie) return failure(new KinoApiError(`No movie with id ${movieId}`));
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
      description: 'Cinemas in a region, with the cinemaId used to filter get_showtimes.',
      inputSchema: { region },
      annotations: readOnly,
    },
    guarded(async ({ region }) => {
      const cinemas = await kino.getCinemas([region]);
      return json(cinemas.map((c) => ({ cinemaId: c.firmId, name: c.name })));
    }),
  );

  server.registerTool(
    'get_show_dates',
    {
      title: 'Show dates for a movie',
      description: 'Dates on which a movie has screenings, optionally limited to a region.',
      inputSchema: {
        movieId: z.string().min(1).describe('movieId from search_movies'),
        region: region.optional(),
      },
      annotations: readOnly,
    },
    guarded(async ({ movieId, region }) =>
      json(await kino.getShowDates(movieId, region ? [region] : undefined)),
    ),
  );

  server.registerTool(
    'get_showtimes',
    {
      title: 'Showtimes',
      description:
        'Upcoming screenings on one date in a region, optionally for one movie and/or one cinema. ' +
        'Past screenings are excluded. Start times are Danish local time.',
      inputSchema: {
        region,
        date: isoDate.optional(),
        movieId: z.string().min(1).optional().describe('movieId from search_movies'),
        cinemaId: z.number().int().optional().describe('cinemaId from list_cinemas'),
      },
      annotations: readOnly,
    },
    guarded(async ({ region, date, movieId, cinemaId }) => {
      const shows = await kino.getShows({
        locations: [region],
        date: date ?? todayInDenmark(),
        movieId,
        firmId: cinemaId,
      });
      shows.sort((a, b) => a.showStart.localeCompare(b.showStart));
      return json(shows.map(compactShow));
    }),
  );
}
