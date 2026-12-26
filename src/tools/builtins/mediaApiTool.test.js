import test from 'node:test';
import assert from 'node:assert/strict';
import { mediaApiTool } from './mediaApiTool.js';

const json = body => new Response(JSON.stringify(body), { status: 200 });
const song = { trackId: 1, trackName: '晴天', artistName: '周杰伦', collectionName: '叶惠美' };
function withSources(t, { musicbrainz, itunes }) {
  const asked = [], before = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const source = String(url).includes('musicbrainz') ? 'musicbrainz' : 'itunes';
    asked.push(source);
    return (source === 'musicbrainz' ? musicbrainz : itunes)(new URL(url), options);
  };
  t.after(() => { globalThis.fetch = before; });
  return asked;
}
const down = async () => { throw new TypeError('fetch failed'); };

test('the second source is asked when the first cannot be reached or has nothing', async t => {
  for (const [musicbrainz, note] of [[down, /musicbrainz could not be asked \(fetch failed\)/], [async () => new Response('', { status: 503 }), /musicbrainz could not be asked \(MusicBrainz returned 503\)/], [async () => json({ recordings: [] }), /musicbrainz has nothing for it/]]) {
    const asked = withSources(t, { musicbrainz, itunes: async () => json({ results: [song] }) });
    const result = await mediaApiTool.run({ operation: 'search_track', query: '晴天 周杰伦' });
    assert.deepEqual([result.ok, result.meta?.source, asked], [true, 'itunes', ['musicbrainz', 'itunes']]);
    assert.match(result.output, note);
    assert.match(result.output, /晴天/);
  }
});

test('albums and artists have the second source too', async t => {
  const entities = [];
  withSources(t, { musicbrainz: down, itunes: async url => { entities.push(url.searchParams.get('entity')); return json({ results: [entities.length === 1 ? { artistName: '周杰伦', collectionName: '叶惠美' } : { artistName: '周杰伦', primaryGenreName: 'Mandopop' }] }); } });
  assert.match((await mediaApiTool.run({ operation: 'search_album', query: '叶惠美' })).output, /"title": "叶惠美"/);
  assert.match((await mediaApiTool.run({ operation: 'search_artist', query: '周杰伦' })).output, /"title": "周杰伦"/);
  assert.deepEqual(entities, ['album', 'musicArtist']);
});

test('nothing found and nobody reached are two answers, and a source that was asked for is the only one asked', async t => {
  let asked = withSources(t, { musicbrainz: down, itunes: async () => json({ results: [] }) });
  const result = await mediaApiTool.run({ operation: 'search_track', query: 'x' });
  assert.deepEqual([result.ok, result.error], [false, 'SOURCE_UNAVAILABLE']);
  assert.match(result.output, /musicbrainz could not be asked .*; itunes has nothing for it/);
  asked = withSources(t, { musicbrainz: async () => json({ recordings: [] }), itunes: async () => json({ results: [song] }) });
  assert.deepEqual([(await mediaApiTool.run({ operation: 'search_track', query: 'x', backend: 'musicbrainz' })).error, asked], ['NO_RESULTS', ['musicbrainz']]);
});

test('a stop ends the search instead of moving on to the next source', async t => {
  const controller = new AbortController();
  const asked = withSources(t, { musicbrainz: async () => { controller.abort(); throw controller.signal.reason; }, itunes: async () => json({ results: [song] }) });
  assert.equal((await mediaApiTool.run({ operation: 'search_track', query: 'x' }, { signal: controller.signal })).ok, false);
  assert.deepEqual(asked, ['musicbrainz']);
});
