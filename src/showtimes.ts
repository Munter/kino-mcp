import type { Show } from './kino-client.ts';
import { favouriteRank, isExcluded, matchedTags, type Preferences } from './preferences.ts';

export interface FormatOptions {
  groupBy: 'movie' | 'show';
  includeTicketLinks: boolean;
  /** Maximum shows (groupBy show) or movies (groupBy movie). */
  limit: number;
}

const tagsOf = (show: Show) => show.versionTags?.map((t) => t.tag).filter(Boolean) ?? [];
const nonEmpty = <T>(list: T[]) => (list.length ? list : undefined);

function flags(show: Show, prefs: Preferences | null) {
  return {
    favourite: prefs && favouriteRank(show, prefs) !== undefined ? true : undefined,
    excluded: prefs && isExcluded(show, prefs) ? true : undefined,
  };
}

export function showRow(show: Show, prefs: Preferences | null, includeTicketLinks: boolean) {
  return {
    showId: show.id,
    start: show.showStart,
    movie: show.movieTitle,
    movieId: show.movieMainVersionId,
    cinema: show.theaterName,
    cinemaId: show.theaterId,
    ...flags(show, prefs),
    screen: show.screenName || undefined,
    type: show.showType || undefined,
    tags: tagsOf(show),
    preferredTags: prefs ? nonEmpty(matchedTags(show, prefs)) : undefined,
    tickets: includeTicketLinks ? show.ticketSaleUrl || undefined : undefined,
  };
}

/**
 * Groups already-ranked shows by movie, then cinema. Movies and cinemas keep the order of
 * their best-ranked show; times within a cinema are chronological.
 */
export function groupByMovie(ranked: Show[], prefs: Preferences | null, includeTicketLinks: boolean) {
  const movies = new Map<string, { movie: string; movieId: string; cinemas: Map<number, Show[]> }>();
  for (const show of ranked) {
    const key = show.movieMainVersionId || show.movieTitle;
    let movie = movies.get(key);
    if (!movie) {
      movie = { movie: show.movieTitle, movieId: show.movieMainVersionId, cinemas: new Map() };
      movies.set(key, movie);
    }
    const atCinema = movie.cinemas.get(show.theaterId) ?? [];
    atCinema.push(show);
    movie.cinemas.set(show.theaterId, atCinema);
  }
  return [...movies.values()].map((m) => ({
    movie: m.movie,
    movieId: m.movieId,
    cinemas: [...m.cinemas.values()].map((shows) => {
      const first = shows[0]!;
      return {
        cinema: first.theaterName,
        cinemaId: first.theaterId,
        ...flags(first, prefs),
        shows: [...shows]
          .sort((a, b) => a.showStart.localeCompare(b.showStart))
          .map((s) => ({
            time: s.showStart.slice(11, 16),
            showId: s.id,
            type: s.showType || undefined,
            tags: tagsOf(s),
            preferredTags: prefs ? nonEmpty(matchedTags(s, prefs)) : undefined,
            tickets: includeTicketLinks ? s.ticketSaleUrl || undefined : undefined,
          })),
      };
    }),
  }));
}

export function formatShows(ranked: Show[], prefs: Preferences | null, opts: FormatOptions) {
  if (opts.groupBy === 'show') {
    const rows = ranked.slice(0, opts.limit).map((s) => showRow(s, prefs, opts.includeTicketLinks));
    return { shows: rows, omitted: ranked.length - rows.length || undefined };
  }
  const all = groupByMovie(ranked, prefs, opts.includeTicketLinks);
  const movies = all.slice(0, opts.limit);
  return { movies, omittedMovies: all.length - movies.length || undefined };
}
