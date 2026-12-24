// The address check itself: names are judged by what they resolve to.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createNetworkGuard, _setLookupForTests } from './networkGuard.js';
import { normalizeAddressRanges } from '../shared/addressRanges.js';
import { signWorkspaceFileUrl } from './urlSigning.js';

let names = {};
test.beforeEach(() => _setLookupForTests(async host => {
  if (!names[host]) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
  return names[host].map(address => ({ address, family: address.includes(':') ? 6 : 4 }));
}));
test.afterEach(() => { names = {}; _setLookupForTests(null); });
const verdict = (guard, url) => guard.check(url).then(target => target.local ? 'allowed' : 'public', error => error.code);

test('a public name that resolves to a local or metadata address is treated as that address', async () => {
  names = { 'site.test': ['93.184.215.14'], 'router.test': ['192.168.1.1'], 'mixed.test': ['93.184.215.14', '::1'], 'cloud.test': ['169.254.169.254'] };
  const guard = createNetworkGuard({ config: {} });
  assert.equal(await verdict(guard, 'https://site.test/'), 'public');
  assert.equal(await verdict(guard, 'http://router.test/'), 'LOCAL_ADDRESS');
  assert.equal(await verdict(guard, 'http://mixed.test/'), 'LOCAL_ADDRESS', 'one local address is enough');
  assert.equal(await verdict(guard, 'http://cloud.test/'), 'FORBIDDEN_ADDRESS');
  assert.equal(await verdict(guard, 'http://metadata.google.internal/'), 'FORBIDDEN_ADDRESS');
  assert.equal(await verdict(guard, 'http://gone.test/'), 'ENOTFOUND', 'a name nobody could check is not opened');
  assert.equal((await guard.preflight('http://gone.test/')).local, false, 'the early check leaves it to the reader');
  assert.equal(await verdict(guard, 'file:///etc/hosts'), 'UNSUPPORTED_SCHEME');
});

test('a yes covers one host, port and address', async () => {
  names = { 'nas.test': ['192.168.1.20'] };
  const guard = createNetworkGuard({ config: {} });
  const error = await guard.check('http://nas.test:5000/files').catch(failure => failure);
  assert.deepEqual([error.host, error.port, error.addresses], ['nas.test', 5000, ['192.168.1.20']]);
  guard.approve(error);
  assert.equal(await verdict(guard, 'http://nas.test:5000/other'), 'allowed');
  assert.equal(await verdict(guard, 'http://nas.test:5001/'), 'LOCAL_ADDRESS', 'another port');
  names['nas.test'] = ['127.0.0.1'];
  assert.equal(await verdict(guard, 'http://nas.test:5000/'), 'LOCAL_ADDRESS', 'the name now points elsewhere');
  names['nas.test'] = ['169.254.169.254'];
  guard.approve(await guard.check('http://nas.test:5000/').catch(failure => failure));
  assert.equal(await verdict(guard, 'http://nas.test:5000/'), 'FORBIDDEN_ADDRESS', 'no yes opens a metadata address');
});

test('addresses a proxy makes up count as public for names, never for typed addresses, loopback or intranet names', async () => {
  names = { 'site.test': ['198.18.0.7'], 'other.test': ['10.99.0.7'], 'nas.local': ['198.18.0.8'], 'trick.test': ['127.0.0.1'] };
  const usual = createNetworkGuard({ config: {} });
  assert.equal(await verdict(usual, 'https://site.test/'), 'public', 'the usual range works without a setting');
  assert.equal(await verdict(usual, 'http://198.18.0.7/'), 'LOCAL_ADDRESS');
  assert.equal(await verdict(usual, 'http://nas.local/'), 'LOCAL_ADDRESS');
  assert.equal(await verdict(usual, 'https://other.test/'), 'LOCAL_ADDRESS');
  const custom = createNetworkGuard({ config: { proxyAddressRanges: ['10.99.0.0/16', '127.0.0.0/8'] } });
  assert.equal(await verdict(custom, 'https://other.test/'), 'public');
  assert.equal(await verdict(custom, 'https://site.test/'), 'LOCAL_ADDRESS', 'a saved list replaces the usual one');
  assert.equal(await verdict(custom, 'http://trick.test/'), 'LOCAL_ADDRESS');
  assert.deepEqual(normalizeAddressRanges(['FC00::/18', 'fc00::/18', '0.0.0.0/0', '10.0.0.0/33', 'text']), ['fc00::/18']);
  assert.deepEqual([normalizeAddressRanges(undefined), normalizeAddressRanges([])], [['198.18.0.0/15'], []]);
});

test('Melo may read a file link it signed itself, and only that', async () => {
  const guard = createNetworkGuard({ config: {} });
  const own = signWorkspaceFileUrl('/tmp/report.pdf');
  assert.equal(await verdict(guard, own), 'allowed');
  assert.equal(await verdict(guard, own.replace(/s=.{4}/, 's=AAAA')), 'LOCAL_ADDRESS');
  assert.equal(await verdict(guard, new URL('/api/health', own).href), 'LOCAL_ADDRESS');
});
