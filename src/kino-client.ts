// Client for the GraphQL API behind kino.dk. The API is undocumented and
// unauthenticated for the read queries used here; it can change without notice.

export const DEFAULT_ENDPOINT = 'https://kinodk-movieinfoqs.azurewebsites.net/graphql';

export type Fetch = typeof fetch;

export interface KinoClientOptions {
  endpoint?: string;
  fetch?: Fetch;
  timeoutMs?: number;
}

export interface Movie {
  mainVersionId: string;
  title: string;
  titleOriginal: string | null;
  lengthInMinutes: number;
  premiere: string | null;
  rating: string | null;
  genres: string[] | null;
}

export interface MovieDetails extends Movie {
  languages: string[] | null;
  nationalities: string[] | null;
  synopsisIngress: string | null;
  synopsisBodyText: string | null;
  userRatingAvg: number;
  userRatingNum: number;
}

export interface Cinema {
  name: string;
  firmId: number;
}

export interface Show {
  id: number;
  movieMainVersionId: string;
  movieTitle: string;
  showStart: string;
  theaterId: number;
  theaterName: string;
  firmName: string | null;
  screenName: string | null;
  showType: string | null;
  ticketSaleUrl: string | null;
  versionTags: { tag: string }[] | null;
}

export interface ShowsFilter {
  locations?: string[];
  date?: string;
  movieId?: string;
  firmId?: number;
}

export class KinoApiError extends Error {}

const SHOW_FIELDS =
  'id movieMainVersionId movieTitle showStart theaterId theaterName firmName screenName showType ticketSaleUrl versionTags { tag }';

const MOVIE_FIELDS = 'mainVersionId title titleOriginal lengthInMinutes premiere rating genres';

export class KinoClient {
  readonly #endpoint: string;
  readonly #fetch: Fetch;
  readonly #timeoutMs: number;

  constructor(options: KinoClientOptions = {}) {
    this.#endpoint = options.endpoint ?? DEFAULT_ENDPOINT;
    this.#fetch = options.fetch ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? 15_000;
  }

  async query<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const res = await this.#fetch(this.#endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/graphql-response+json, application/json',
      },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(this.#timeoutMs),
    });
    const body = (await res.json().catch(() => null)) as
      | { data?: T; errors?: { message: string }[] }
      | null;
    if (body?.errors?.length) {
      throw new KinoApiError(body.errors.map((e) => e.message).join('; '));
    }
    if (!res.ok || !body?.data) {
      throw new KinoApiError(`kino API returned HTTP ${res.status}`);
    }
    return body.data;
  }

  async searchMovies(searchText: string, maxNumItems = 10): Promise<Movie[]> {
    const data = await this.query<{ movieQuery: { searchForMovies: Movie[] | null } }>(
      `query ($searchText: String, $maxNumItems: Int) {
        movieQuery { searchForMovies(searchText: $searchText, maxNumItems: $maxNumItems) { ${MOVIE_FIELDS} } }
      }`,
      { searchText, maxNumItems },
    );
    return data.movieQuery.searchForMovies ?? [];
  }

  async getMovie(movieId: string): Promise<MovieDetails | null> {
    const data = await this.query<{ movieQuery: { getMovie: MovieDetails | null } }>(
      `query ($movieId: String) {
        movieQuery { getMovie(movieId: $movieId) {
          ${MOVIE_FIELDS} languages nationalities synopsisIngress synopsisBodyText userRatingAvg userRatingNum
        } }
      }`,
      { movieId },
    );
    return data.movieQuery.getMovie;
  }

  async searchLocations(searchText: string): Promise<string[]> {
    const data = await this.query<{ cinemaQuery: { searchForLocations: { name: string }[] | null } }>(
      `query ($searchText: String) { cinemaQuery { searchForLocations(searchText: $searchText) { name } } }`,
      { searchText },
    );
    return (data.cinemaQuery.searchForLocations ?? []).map((l) => l.name);
  }

  async getCinemas(locations: string[]): Promise<Cinema[]> {
    const data = await this.query<{ cinemaQuery: { getCinemas: Cinema[] | null } }>(
      `query ($locations: [String]) { cinemaQuery { getCinemas(locations: $locations) { name firmId } } }`,
      { locations },
    );
    return data.cinemaQuery.getCinemas ?? [];
  }

  async getShowDates(movieId: string, locations?: string[]): Promise<string[]> {
    const data = await this.query<{ showQuery: { getShowDates: { date: string }[] | null } }>(
      `query ($movieId: String, $locations: [String]) {
        showQuery { getShowDates(movieId: $movieId, locations: $locations) { date } }
      }`,
      { movieId, locations },
    );
    return (data.showQuery.getShowDates ?? []).map((d) => d.date.slice(0, 10));
  }

  /** One show. The API finds it only together with its cinema: firmId is the show's theaterId. */
  async getShow(showId: number, firmId: number): Promise<Show | null> {
    const data = await this.query<{ showQuery: { getShow: Show | null } }>(
      `query ($showId: Int, $firmId: Int) {
        showQuery { getShow(showId: $showId, firmId: $firmId) { ${SHOW_FIELDS} } }
      }`,
      { showId, firmId },
    );
    return data.showQuery.getShow;
  }

  async getShows(filter: ShowsFilter): Promise<Show[]> {
    const data = await this.query<{ showQuery: { getShows: Show[] | null } }>(
      `query ($locations: [String], $movieId: String, $date: String, $firmId: Int) {
        showQuery { getShows(locations: $locations, movieId: $movieId, date: $date, firmId: $firmId, removePastShows: true) {
          ${SHOW_FIELDS}
        } }
      }`,
      { ...filter },
    );
    return data.showQuery.getShows ?? [];
  }
}
