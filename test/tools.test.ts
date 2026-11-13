import assert from 'node:assert/strict';
import { test } from 'node:test';
import { todayInDenmark } from '../src/tools.ts';
import { type Captured, call, callJson, connect, fakeKino, show } from './helpers/fakes.ts';

test('anonymous server lists only the read-only listing tools', async () => {
  const client = await connect({ kino: { fetch: fakeKino(() => ({ data: {} })) } });
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    'find_region',
    'get_movie',
    'get_show_dates',
    'get_showtimes',
    'list_cinemas',
    'search_movies',
  ]);
  assert.ok(tools.every((t) => t.annotations?.readOnlyHint));
});

test('get_showtimes maps args to API variables and returns compact rows by time', async () => {
  const captured: Captured[] = [];
  const fetch = fakeKino(
    () => ({
      data: {
        showQuery: {
          getShows: [show(2, '2026-11-14T18:00:00', 'Gloria Biograf'), show(1, '2026-11-14T12:00:00', 'Gloria Biograf')],
        },
      },
    }),
    captured,
  );
  const client = await connect({ kino: { fetch } });

  const out = await callJson(client, 'get_showtimes', {
    region: 'Storkøbenhavn',
    date: '2026-11-14',
    movieId: '100011294',
    cinemaId: 17,
  });

  assert.deepEqual(captured[0]?.variables, {
    locations: ['Storkøbenhavn'],
    date: '2026-11-14',
    movieId: '100011294',
    firmId: 17,
  });
  assert.equal(out.profileApplied, false);
  assert.equal(out.totalShows, 2);
  assert.deepEqual(out.shows.map((r: { showId: number }) => r.showId), [1, 2]);
  assert.deepEqual(out.shows[0], {
    showId: 1,
    start: '2026-11-14T12:00:00',
    movie: 'Rose (2026)',
    movieId: '100011294',
    cinema: 'Gloria Biograf',
    screen: 'Sal 1',
    tags: ['2D'],
    tickets: 'https://example.test/t',
  });
});

test('get_showtimes defaults the date to today in Denmark', async () => {
  const captured: Captured[] = [];
  const client = await connect({ kino: { fetch: fakeKino(() => ({ data: { showQuery: { getShows: [] } } }), captured) } });
  await callJson(client, 'get_showtimes', { region: 'Aarhus' });
  assert.equal(captured[0]?.variables.date, todayInDenmark());
});

test('todayInDenmark uses Copenhagen time, not UTC', () => {
  // 23:30 UTC on 13 Nov is 00:30 on 14 Nov in Copenhagen (CET, UTC+1).
  assert.equal(todayInDenmark(new Date('2026-11-13T23:30:00Z')), '2026-11-14');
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
