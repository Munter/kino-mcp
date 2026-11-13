import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filmWeekEnd, possiblyIncomplete, todayInDenmark, weekday } from '../src/dates.ts';
import { type Captured, call, callJson, connect, fakeKino, show } from './helpers/fakes.ts';

test('anonymous server lists only the read-only listing tools', async () => {
  const client = await connect({ kino: { fetch: fakeKino(() => ({ data: {} })) } });
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    'find_region',
    'get_movie',
    'get_show_dates',
    'get_showtimes',
    'get_ticket_link',
    'list_cinemas',
    'search_movies',
  ]);
  assert.ok(tools.every((t) => t.annotations?.readOnlyHint));
});

const twoShows = () => ({
  data: {
    showQuery: {
      getShows: [show(2, '2026-11-14T18:00:00', 'Gloria Biograf'), show(1, '2026-11-14T12:00:00', 'Gloria Biograf')],
    },
  },
});

test('get_showtimes maps args to API variables; groupBy show gives rows by time without ticket links', async () => {
  const captured: Captured[] = [];
  const client = await connect({ kino: { fetch: fakeKino(twoShows, captured) } });

  const out = await callJson(client, 'get_showtimes', {
    region: 'Storkøbenhavn',
    date: '2026-11-14',
    movieId: '100011294',
    cinemaId: 7,
    groupBy: 'show',
  });

  assert.deepEqual(captured[0]?.variables, {
    locations: ['Storkøbenhavn'],
    date: '2026-11-14',
    movieId: '100011294',
    firmId: 7,
  });
  assert.equal(out.weekday, 'Saturday');
  assert.equal(out.profileApplied, false);
  assert.deepEqual(out.shows.map((r: { showId: number }) => r.showId), [1, 2]);
  assert.deepEqual(out.shows[0], {
    showId: 1,
    start: '2026-11-14T12:00:00',
    movie: 'Rose (2026)',
    movieId: '100011294',
    cinema: 'Gloria Biograf',
    cinemaId: 7,
    screen: 'Sal 1',
    tags: ['2D'],
  });
});

test('includeTicketLinks adds the URLs', async () => {
  const client = await connect({ kino: { fetch: fakeKino(twoShows) } });
  const out = await callJson(client, 'get_showtimes', { region: 'X', groupBy: 'show', includeTicketLinks: true });
  assert.equal(out.shows[0].tickets, 'https://example.test/t');
});

test('groupBy movie (the default) nests cinemas and HH:MM times, keeping rank order', async () => {
  const other = { title: 'Naza', id: '200' };
  const shows = [
    show(1, '2026-11-14T20:00:00', 'Grand Teatret'),
    show(2, '2026-11-14T12:00:00', 'Dagmar Teatret', ['2D'], other),
    show(3, '2026-11-14T14:00:00', 'Grand Teatret'),
    show(4, '2026-11-14T16:00:00', 'Gloria Biograf'),
  ];
  const client = await connect({ kino: { fetch: fakeKino(() => ({ data: { showQuery: { getShows: shows } } })) } });
  const out = await callJson(client, 'get_showtimes', { region: 'X', date: '2026-11-14' });

  assert.equal(out.shows, undefined);
  assert.deepEqual(out.movies.map((m: { movie: string }) => m.movie), ['Naza', 'Rose (2026)']);
  const rose = out.movies[1];
  assert.deepEqual(
    rose.cinemas.map((c: { cinema: string; shows: { time: string }[] }) => [c.cinema, c.shows.map((s) => s.time)]),
    [
      ['Grand Teatret', ['14:00', '20:00']],
      ['Gloria Biograf', ['16:00']],
    ],
  );
  assert.equal(rose.cinemas[0].cinemaId, 9);
});

test('limit counts movies when grouped and reports what was left out', async () => {
  const shows = [1, 2, 3].map((i) => show(i, `2026-11-14T1${i}:00:00`, 'Grand Teatret', ['2D'], { title: `M${i}`, id: `${i}` }));
  const client = await connect({ kino: { fetch: fakeKino(() => ({ data: { showQuery: { getShows: shows } } })) } });
  const out = await callJson(client, 'get_showtimes', { region: 'X', limit: 2 });
  assert.equal(out.movies.length, 2);
  assert.equal(out.omittedMovies, 1);
});

test('get_showtimes defaults the date to today in Denmark', async () => {
  const captured: Captured[] = [];
  const client = await connect({ kino: { fetch: fakeKino(() => ({ data: { showQuery: { getShows: [] } } }), captured) } });
  const out = await callJson(client, 'get_showtimes', { region: 'Aarhus' });
  assert.equal(captured[0]?.variables.date, todayInDenmark());
  assert.equal(out.possiblyIncomplete, undefined);
});

test('dates past the current film week are flagged as possibly incomplete', async () => {
  const client = await connect({ kino: { fetch: fakeKino(() => ({ data: { showQuery: { getShows: [] } } })) } });
  const out = await callJson(client, 'get_showtimes', { region: 'Aarhus', date: '2099-01-01' });
  assert.equal(out.possiblyIncomplete, true);
  assert.match(out.note, /Thursday to Wednesday/);
});

test('film week runs Thursday to Wednesday', () => {
  // 2026-11-13 is a Friday; its film week ends Wednesday 18 Nov.
  assert.equal(weekday('2026-11-13'), 'Friday');
  assert.equal(filmWeekEnd('2026-11-13'), '2026-11-18');
  assert.equal(filmWeekEnd('2026-11-18'), '2026-11-18');
  assert.equal(filmWeekEnd('2026-11-19'), '2026-11-25');
  assert.equal(possiblyIncomplete('2026-11-18', '2026-11-13'), false);
  assert.equal(possiblyIncomplete('2026-11-20', '2026-11-13'), true);
});

test('todayInDenmark uses Copenhagen time, not UTC', () => {
  // 23:30 UTC on 13 Nov is 00:30 on 14 Nov in Copenhagen (CET, UTC+1).
  assert.equal(todayInDenmark(new Date('2026-11-13T23:30:00Z')), '2026-11-14');
});

test('get_ticket_link looks the show up with its cinema and returns the URL', async () => {
  const captured: Captured[] = [];
  const fetch = fakeKino(
    (req) =>
      req.variables.showId === 1
        ? { data: { showQuery: { getShow: show(1, '2026-11-20T19:30:00', 'Grand Teatret') } } }
        : { data: { showQuery: { getShow: null } } },
    captured,
  );
  const client = await connect({ kino: { fetch } });
  const out = await callJson(client, 'get_ticket_link', { showId: 1, cinemaId: 9 });
  assert.deepEqual(captured[0]?.variables, { showId: 1, firmId: 9 });
  assert.deepEqual(out, {
    showId: 1,
    movie: 'Rose (2026)',
    cinema: 'Grand Teatret',
    start: '2026-11-20T19:30:00',
    weekday: 'Friday',
    tickets: 'https://example.test/t',
  });
  const missing = await call(client, 'get_ticket_link', { showId: 2, cinemaId: 9 });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /not found/);
});

test('without a region or saved profile, get_showtimes explains what to do', async () => {
  const captured: Captured[] = [];
  const client = await connect({ kino: { fetch: fakeKino(() => ({ data: {} }), captured) } });
  const { isError, text } = await call(client, 'get_showtimes', {});
  assert.equal(isError, true);
  assert.match(text, /find_region/);
  assert.equal(captured.length, 0);
});

test('GraphQL errors come back as tool errors', async () => {
  const client = await connect({ kino: { fetch: fakeKino(() => ({ errors: [{ message: 'boom' }] })) } });
  const { isError, text } = await call(client, 'search_movies', { query: 'x' });
  assert.equal(isError, true);
  assert.match(text, /kino API error: boom/);
});

test('invalid date is rejected before reaching the API', async () => {
  const captured: Captured[] = [];
  const client = await connect({ kino: { fetch: fakeKino(() => ({ data: {} }), captured) } });
  const { isError } = await call(client, 'get_showtimes', { region: 'Aarhus', date: '14/11/2026' });
  assert.equal(isError, true);
  assert.equal(captured.length, 0);
});
