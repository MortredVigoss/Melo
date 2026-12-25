// One location switch for every Agent on this computer (user decision 2026-12-26).
// It is a device-local preference: never synced, on until the user turns it off.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequestContext } from '../../runtime/requestContext.js';
import { runWithRequestContext } from '../../runtime/requestScope.js';
import { loadState } from '../../state/stateStore.js';
import { updateLocalProfile } from './localProfile.js';
import { getDesktopBootstrap } from '../desktop/bootstrap.js';
import { normalizeLocalPreferences, validateLocalPreferencePatch } from '../../domain/settings/localPreferences.js';
import { deviceLocationTool } from '../../tools/builtins/deviceLocationTool.js';

test('location is on by default, takes only a yes or no, and the old per-Agent switches are gone', () => {
  assert.equal(normalizeLocalPreferences({}).location, true);
  assert.equal(normalizeLocalPreferences({ location: false }).location, false);
  assert.equal(normalizeLocalPreferences({ location: 'no' }).location, true);
  assert.deepEqual(Object.keys(normalizeLocalPreferences({ agentDevice: { main: { location: true } } })).filter(key => key === 'agentDevice'), []);
  assert.throws(() => validateLocalPreferencePatch({ location: 'yes' }), /无效/);
  assert.throws(() => validateLocalPreferencePatch({ agentDevice: { main: { location: true } } }), /无效/);
});

test('the one switch governs every Agent, and while it is off the shell is never asked', async t => {
  const home = await mkdtemp(join(tmpdir(), 'melo-location-switch-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await runWithRequestContext(createRequestContext({ home, env: { MELO_TEST_MODE: '1' } }), async () => {
    let shellCalls = 0;
    const read = agentId => deviceLocationTool.run({}, { meloHome: home, agentId, fetchImpl: async () => { shellCalls += 1; return { json: async () => ({ ok: true, latitude: -37.81, longitude: 144.96 }) }; } });
    for (const agentId of ['main', 'research', 'custom-1']) assert.equal((await read(agentId)).ok, true, agentId);
    assert.equal(shellCalls, 3);
    await updateLocalProfile({ preferences: { location: false } });
    assert.equal((await loadState({ home })).settings.localPreferences.location, false);
    assert.equal((await getDesktopBootstrap()).settings.localPreferences.location, false, 'the settings page reads the same switch');
    for (const agentId of ['main', 'research', 'custom-1']) {
      const off = await read(agentId);
      assert.equal(off.error, 'LOCATION_NOT_ENABLED');
      assert.match(off.output, /系统设置/);
    }
    assert.equal(shellCalls, 3, 'no read while the switch is off');
    await updateLocalProfile({ preferences: { textSize: 'large' } });
    assert.equal((await loadState({ home })).settings.localPreferences.location, false, 'another setting leaves it off');
    await updateLocalProfile({ preferences: { location: true } });
    assert.equal((await read('main')).ok, true);
  });
});
