import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ORIGINAL_HOME = process.env.MELO_HOME, HOME = mkdtempSync(join(tmpdir(), 'melo-mcp-access-'));
process.env.MELO_HOME = HOME;
process.env.MELO_TEST_MODE = '1';
mkdirSync(join(HOME, 'desktop'), { recursive: true });
after(() => {
  rmSync(HOME, { recursive: true, force: true });
  if (ORIGINAL_HOME === undefined) delete process.env.MELO_HOME; else process.env.MELO_HOME = ORIGINAL_HOME;
});

const { agentIdList, mcpAccess, saveMcpCallTime, setMcpServerAgents } = await import('./mcpAccess.js');
const { loadState, updateStateAtomically } = await import('../../state/stateStore.js');

const PROFILES = {
  main: { id: 'main', name: 'Main agent', tools: ['local-files'], enabledMcpServerIds: ['kept'], capabilities: { network: true, mcpServers: ['kept'], tools: ['local-files'] } },
  offline: { id: 'offline', name: 'Offline', enabledMcpServerIds: ['notes'], capabilities: { network: false, mcpServers: ['notes'] } },
  older: { id: 'older', name: 'From before the capabilities', enabledMcpServerIds: [] },
  research: { id: 'research', name: 'Retired', enabledMcpServerIds: ['notes'] },
};

test('exactly the ticked Agents may use a server, and nothing else about any Agent changes', async () => {
  await updateStateAtomically(state => ({ ...state, agentProfiles: { ...state.agentProfiles, ...structuredClone(PROFILES) } }));
  const before = (await loadState()).agentProfiles;
  const agentIds = await setMcpServerAgents('notes', ['main', 'older', 'nobody']);
  const { agentProfiles } = await loadState();
  assert.deepEqual(agentIds.filter(id => id !== 'research').sort(), ['main', 'older']);
  assert.deepEqual(agentProfiles.main.capabilities.mcpServers, ['kept', 'notes']);
  assert.deepEqual(agentProfiles.main.enabledMcpServerIds, ['kept', 'notes']);
  assert.equal(agentProfiles.offline.capabilities.mcpServers.includes('notes'), false, 'left out means it may not');
  assert.equal(agentProfiles.nobody, undefined, 'an unknown id makes no Agent');
  assert.deepEqual(agentProfiles.research, before.research, 'an Agent the page does not list stays as it was');
  const rest = ({ enabledMcpServerIds, capabilities, ...profile }) => ({ ...profile, capabilities: capabilities && { ...capabilities, mcpServers: null } });
  for (const id of ['main', 'offline', 'older']) assert.deepEqual(rest(agentProfiles[id]), rest(before[id]), id);
  assert.deepEqual((await setMcpServerAgents('notes', ['main', 'older'])).filter(id => id !== 'research').sort(), ['main', 'older'], 'saving again adds nothing twice');
  assert.deepEqual((await loadState()).agentProfiles.main.capabilities.mcpServers, ['kept', 'notes']);
});

test('the page is told who is offline and which projects keep a narrower list of their own', () => {
  const access = mcpAccess({ agentProfiles: structuredClone(PROFILES),
    projects: [{ id: 'p1', name: 'Narrow' }, { id: 'p2', name: 'Open' }, { id: 'p3', name: 'Allows it' }],
    projectAgentOverrides: { p1: { main: { enabledMcpServerIds: [] } }, p2: { main: { name: 'Only a name' } }, p3: { main: { enabledMcpServerIds: ['kept'] } } } });
  const listed = access.agents.map(agent => agent.id);
  assert.equal(listed[0], 'main');
  assert.equal(listed.includes('research'), false);
  assert.equal(access.agents.find(agent => agent.id === 'offline').offline, true);
  const kept = access.of('kept', { command: 'notes' });
  assert.ok(kept.agentIds.includes('main'));
  assert.deepEqual(kept.narrowedProjects, ['Narrow']);
  assert.equal(kept.needsNetwork, false);
  assert.equal(access.of('kept', { url: 'https://example.com/mcp' }).needsNetwork, true);
});

test('only a list of ids is taken for one', () => {
  assert.deepEqual(agentIdList(['main', 'main', 'a']), ['main', 'a']);
  for (const wrong of [undefined, 'main', [1], [''], ['x'.repeat(201)], Array(501).fill('a')]) assert.equal(agentIdList(wrong), null);
});

test('the waiting time of one server is saved next to its other settings', async () => {
  const path = join(HOME, 'config.json'), notes = { url: 'https://example.com/mcp', headers: { 'X-Team': 'a' } };
  writeFileSync(path, JSON.stringify({ mcpServers: { notes, other: { command: 'x' } } }));
  const saved = () => JSON.parse(readFileSync(path, 'utf8')).mcpServers;
  assert.equal(await saveMcpCallTime('notes', 900), true);
  assert.deepEqual(saved().notes, { ...notes, timeoutSeconds: 900 });
  assert.deepEqual(saved().other, { command: 'x' });
  for (const [server, seconds] of [['absent', 900], ['constructor', 900], ['notes', 1], ['notes', 4000], ['notes', 90.5], ['notes', '900']]) assert.equal(await saveMcpCallTime(server, seconds), false, `${server} ${seconds}`);
  assert.equal(saved().notes.timeoutSeconds, 900);
});
