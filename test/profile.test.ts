import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyPreferencesUpdate, type Preferences, rankShows } from '../src/preferences.ts';
import { Store } from '../src/store.ts';
import { type Captured, call, callJson, connect, fakeKino, show } from './helpers/fakes.ts';

const shows = [
  show(1, '2026-11-14T12:00:00', 'Empire Bio'),
  show(2, '2026-11-14T13:00:00', 'Dagmar Teatret', ['2D', 'Dansk tekst']),
  show(3, '2026-11-14T14:00:00', 'Grand Teatret', ['2D']),
  show(4, '2026-11-14T15:00:00', 'Gloria Biograf', ['2D', 'Original tale', 'Dansk tekst']),
  show(5, '2026-11-14T11:00:00', 'Dagmar Teatret', ['2D']),
];

const grand = { cinemaId: 9, name: 'Grand Teatret' };
const dagmar = { cinemaId: 17, name: 'Dagmar Teatret' };
const gloria = { cinemaId: 7, name: 'Gloria Biograf' };
const empire = { cinemaId: 6, name: 'Empire Bio' };

const prefs: Preferences = {
  region: 'Storkøbenhavn',
  favouriteCinemas: [grand, dagmar],
  excludedCinemas: [empire],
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

test('cinemas match by id, with the name as fallback if kino.dk renumbers', () => {
  assert.equal(ids(rankShows(shows, { favouriteCinemas: [{ cinemaId: 9, name: 'Old name' }] }, opts))[0], 3);
  assert.equal(ids(rankShows(shows, { favouriteCinemas: [{ cinemaId: 999, name: 'grand teatret' }] }, opts))[0], 3);
});

test('no profile means chronological and unfiltered', () => {
  assert.deepEqual(ids(rankShows(shows, null, opts)), [5, 1, 2, 3, 4]);
});

test('update: changing one field keeps the rest', () => {
  assert.deepEqual(applyPreferencesUpdate(prefs, { region: 'Aarhus' }), { ...prefs, region: 'Aarhus' });
  assert.deepEqual(applyPreferencesUpdate(prefs, { addFavouriteCinemas: [gloria] }).favouriteCinemas, [
    grand,
    dagmar,
    gloria,
  ]);
});

test('update: add at a position, move an existing favourite, remove by id or name', () => {
  const p1 = applyPreferencesUpdate(prefs, { addFavouriteCinemas: [{ ...gloria, position: 1 }] });
  assert.deepEqual(p1.favouriteCinemas, [gloria, grand, dagmar]);
  const p2 = applyPreferencesUpdate(p1, { addFavouriteCinemas: [{ ...dagmar, position: 1 }] });
  assert.deepEqual(p2.favouriteCinemas, [dagmar, gloria, grand]);
  const p3 = applyPreferencesUpdate(p2, { removeFavouriteCinemas: [7, 'grand teatret'] });
  assert.deepEqual(p3.favouriteCinemas, [dagmar]);
});

test('update: favouriting an excluded cinema un-excludes it, and the reverse', () => {
  const p1 = applyPreferencesUpdate(prefs, { addFavouriteCinemas: [empire] });
  assert.equal(p1.excludedCinemas, undefined);
  assert.deepEqual(p1.favouriteCinemas?.at(-1), empire);
  const p2 = applyPreferencesUpdate(p1, { excludeCinemas: [grand] });
  assert.deepEqual(p2.excludedCinemas, [grand]);
  assert.deepEqual(p2.favouriteCinemas, [dagmar, empire]);
});

test('update: null clears a field, clearAll clears everything first', () => {
  const p1 = applyPreferencesUpdate(prefs, { region: null, preferredTags: null, favouriteCinemas: null });
  assert.deepEqual(p1, { excludedCinemas: [empire] });
  assert.deepEqual(applyPreferencesUpdate(prefs, { clearAll: true, region: 'Odense' }), { region: 'Odense' });
});

test('update: a profile read back is a valid update that changes nothing', () => {
  assert.deepEqual(applyPreferencesUpdate(prefs, prefs), prefs);
  assert.deepEqual(applyPreferencesUpdate(null, prefs), prefs);
});

test('update: limits are enforced on the result', () => {
  const many = Array.from({ length: 31 }, (_, i) => ({ cinemaId: i, name: `C${i}` }));
  assert.throws(() => applyPreferencesUpdate(null, { favouriteCinemas: many }));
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
  await callJson(client, 'update_preferences', prefs);
  assert.deepEqual(await callJson(client, 'get_preferences'), prefs);

  const out = await callJson(client, 'get_showtimes', { date: '2026-11-14', groupBy: 'show' });
  assert.deepEqual(captured[0]?.variables.locations, ['Storkøbenhavn']);
  assert.equal(out.profileApplied, true);
  assert.equal(out.totalShows, 5);
  assert.equal(out.afterFilters, 4);
  assert.deepEqual(out.shows.map((s: { showId: number }) => s.showId), [3, 2, 5, 4]);
  assert.equal(out.shows[0].favourite, true);
  assert.deepEqual(out.shows[1].preferredTags, ['Dansk tekst']);
});

test('"what can I see at my favourites" in one call: grouped, favourites only', async () => {
  const store = new Store(':memory:');
  const client = await profileServer(store);
  await callJson(client, 'update_preferences', prefs);
  const out = await callJson(client, 'get_showtimes', { date: '2026-11-14', onlyFavourites: true });
  const cinemas = out.movies.flatMap((m: { cinemas: { cinema: string }[] }) => m.cinemas.map((c) => c.cinema));
  assert.deepEqual([...new Set(cinemas)], ['Grand Teatret', 'Dagmar Teatret']);
});

test('onlyFavourites without favourites says so instead of returning nothing', async () => {
  const client = await profileServer(new Store(':memory:'));
  await callJson(client, 'update_preferences', { region: 'Aarhus' });
  const { isError, text } = await call(client, 'get_showtimes', { onlyFavourites: true });
  assert.equal(isError, true);
  assert.match(text, /No favourite cinemas/);
});

test('update_preferences edits incrementally through the tool', async () => {
  const store = new Store(':memory:');
  const client = await profileServer(store);
  await callJson(client, 'update_preferences', { region: 'Storkøbenhavn', addFavouriteCinemas: [grand] });
  const out = await callJson(client, 'update_preferences', { addFavouriteCinemas: [dagmar] });
  assert.deepEqual(out.saved, { region: 'Storkøbenhavn', favouriteCinemas: [grand, dagmar] });
  assert.deepEqual(await callJson(client, 'update_preferences', { clearAll: true }), { saved: {} });
  assert.equal(store.getPreferences('u1'), null);
});

test('update_preferences never stores fields outside the schema', async () => {
  const store = new Store(':memory:');
  const client = await profileServer(store);
  // The SDK strips unknown arguments before the handler runs; the reply shows what was kept.
  const out = await callJson(client, 'update_preferences', { region: 'Aarhus', email: 'a@b.c' });
  assert.deepEqual(out, { saved: { region: 'Aarhus' } });
  assert.deepEqual(store.getPreferences('u1'), { region: 'Aarhus' });
});

test('get_my_data exports everything; delete_my_data needs confirm and removes it all', async () => {
  const store = new Store(':memory:');
  const client = await profileServer(store);
  await callJson(client, 'update_preferences', prefs);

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
  assert.match(text, /update_preferences/);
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
