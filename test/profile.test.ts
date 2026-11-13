import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rankShows } from '../src/preferences.ts';
import { Store } from '../src/store.ts';
import { type Captured, call, callJson, connect, fakeKino, show } from './helpers/fakes.ts';

const shows = [
  show(1, '2026-11-14T12:00:00', 'Empire Bio'),
  show(2, '2026-11-14T13:00:00', 'Dagmar Teatret', ['2D', 'Dansk tekst']),
  show(3, '2026-11-14T14:00:00', 'Grand Teatret', ['2D']),
  show(4, '2026-11-14T15:00:00', 'Gloria Biograf', ['2D', 'Original tale', 'Dansk tekst']),
  show(5, '2026-11-14T11:00:00', 'Dagmar Teatret', ['2D']),
];

const prefs = {
  region: 'Storkøbenhavn',
  favouriteCinemas: [
    { cinemaId: 3, name: 'Grand Teatret' },
    { cinemaId: 17, name: 'Dagmar Teatret' },
  ],
  excludedCinemas: [{ cinemaId: 6, name: 'Empire Bio' }],
  preferredTags: ['Original tale', 'Dansk tekst'],
};

const ids = (list: { id: number }[]) => list.map((s) => s.id);
const opts = { sort: 'relevance' as const, onlyFavourites: false, includeExcluded: false };

test('relevance: favourites in order, then tag matches, then time; excluded hidden', () => {
  assert.deepEqual(ids(rankShows(shows, prefs, opts)), [3, 2, 5, 4]);
});

test('time sort keeps filters but orders chronologically', () => {
  assert.deepEqual(ids(rankShows(shows, prefs, { ...opts, sort: 'time' })), [5, 2, 3, 4]);
});

test('onlyFavourites and includeExcluded', () => {
  assert.deepEqual(ids(rankShows(shows, prefs, { ...opts, onlyFavourites: true })), [3, 2, 5]);
  assert.ok(ids(rankShows(shows, prefs, { ...opts, includeExcluded: true })).includes(1));
});

test('cinema names match case-insensitively', () => {
  const p = { favouriteCinemas: [{ cinemaId: 3, name: 'grand teatret' }] };
  assert.equal(ids(rankShows(shows, p, opts))[0], 3);
});

test('no profile means chronological and unfiltered', () => {
  assert.deepEqual(ids(rankShows(shows, null, opts)), [5, 1, 2, 3, 4]);
});

function profileServer(store: Store, captured: Captured[] = []) {
  store.ensureUser('u1');
  return connect({
    kino: { fetch: fakeKino(() => ({ data: { showQuery: { getShows: shows } } }), captured) },
    profiles: { store, userId: () => 'u1' },
  });
}

test('saved profile supplies the region and ranks get_showtimes', async () => {
  const store = new Store(':memory:');
  const captured: Captured[] = [];
  const client = await profileServer(store, captured);

  assert.deepEqual(await callJson(client, 'get_preferences'), {});
  await callJson(client, 'set_preferences', prefs);
  assert.deepEqual(await callJson(client, 'get_preferences'), prefs);

  const out = await callJson(client, 'get_showtimes', { date: '2026-11-14' });
  assert.deepEqual(captured[0]?.variables.locations, ['Storkøbenhavn']);
  assert.equal(out.profileApplied, true);
  assert.equal(out.totalShows, 5);
  assert.equal(out.afterFilters, 4);
  assert.deepEqual(out.shows.map((s: { showId: number }) => s.showId), [3, 2, 5, 4]);
  assert.equal(out.shows[0].favourite, true);
  assert.deepEqual(out.shows[1].preferredTags, ['Dansk tekst']);
});

test('set_preferences replaces the whole profile; empty clears it', async () => {
  const store = new Store(':memory:');
  const client = await profileServer(store);
  await callJson(client, 'set_preferences', prefs);
  await callJson(client, 'set_preferences', { region: 'Aarhus' });
  assert.deepEqual(await callJson(client, 'get_preferences'), { region: 'Aarhus' });
  const { text } = await call(client, 'set_preferences', {});
  assert.match(text, /cleared/);
  assert.deepEqual(await callJson(client, 'get_preferences'), {});
});

test('set_preferences never stores fields outside the schema', async () => {
  const store = new Store(':memory:');
  const client = await profileServer(store);
  // The SDK strips unknown arguments before the handler runs; the reply shows what was kept.
  const out = await callJson(client, 'set_preferences', { region: 'Aarhus', email: 'a@b.c' });
  assert.deepEqual(out, { saved: { region: 'Aarhus' } });
  assert.deepEqual(store.getPreferences('u1'), { region: 'Aarhus' });
});

test('get_my_data exports everything; delete_my_data needs confirm and removes it all', async () => {
  const store = new Store(':memory:');
  const client = await profileServer(store);
  await callJson(client, 'set_preferences', prefs);

  const data = await callJson(client, 'get_my_data');
  assert.equal(data.userId, 'u1');
  assert.deepEqual(data.preferences, prefs);
  assert.match(data.createdOn, /^\d{4}-\d{2}-\d{2}$/);

  assert.equal((await call(client, 'delete_my_data', {})).isError, true);
  assert.equal((await call(client, 'delete_my_data', { confirm: false })).isError, true);
  assert.equal(store.userExists('u1'), true);

  const { isError } = await call(client, 'delete_my_data', { confirm: true });
  assert.equal(isError, false);
  assert.equal(store.userExists('u1'), false);
  assert.equal(store.getPreferences('u1'), null);
});

test('privacy notice is served as a tool', async () => {
  const client = await profileServer(new Store(':memory:'));
  const { text } = await call(client, 'privacy_notice');
  assert.match(text, /## What is stored/);
  assert.match(text, /delete_my_data/);
});

test('retention: purge deletes accounts inactive for a year, with their data', () => {
  let now = Date.parse('2026-01-01T12:00:00Z');
  const store = new Store(':memory:', () => now);
  store.createUser('old');
  store.createUser('active');
  store.setPreferences('old', { region: 'Aarhus' });

  now = Date.parse('2026-12-01T12:00:00Z');
  store.touchUser('active');
  now = Date.parse('2027-01-02T12:00:00Z');

  assert.deepEqual(store.purge(), { users: 1 });
  assert.equal(store.userExists('old'), false);
  assert.equal(store.getPreferences('old'), null);
  assert.equal(store.userExists('active'), true);
});
