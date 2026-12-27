import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { renderAdvancedPage } from '../../advancedPage.js';
import { setLanguage } from '../../i18n.js';
import { updateNeuralWorkspace } from '../../neuralDom.js';

// The page is redrawn on its own while somebody works in the row of a service: its state is read every three
// seconds. These use the renderer and the reconciler of the page.
setLanguage('zh-CN');
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const AGENTS = ['main', 'left', 'right'].map(id => ({ id, name: id }));
const CONNECTED = { status: 'connected', tools: ['note'] }, LOST = { status: 'unavailable', problem: { kind: 'lost' } };
const signIn = { status: 'needed', callbackUrl: 'http://127.0.0.1:1/callback' };

function openPage(first) {
  const app = new JSDOM('<div id="app"></div>').window.document.querySelector('#app');
  const redraw = ({ state, agents = AGENTS }) => updateNeuralWorkspace(app, renderAdvancedPage({ escapeHtml, scheduleRefresh() {},
    data: { customize: { mcpAgents: agents, mcpAuthSurface: [{ id: 'notes', enabled: true, agentIds: agents.map(agent => agent.id), timeoutSeconds: 300 }] } },
    adv: { loaded: true, cliServers: state?.status === 'connected' ? ['notes'] : [], mcpStates: state ? { notes: state } : {} } }));
  redraw(first);
  const find = selector => app.querySelector(`[data-neural-key="mcp-notes"] ${selector}`);
  const ticks = () => Object.fromEntries([...app.querySelectorAll('[data-neural-key="mcp-notes"] [name=agentIds]')].map(box => [box.value, box.checked]));
  return { redraw, find, ticks };
}

for (const [what, before, after] of [
  ['drops', CONNECTED, LOST],
  ['comes back', LOST, CONNECTED],
  ['wants a sign-in', CONNECTED, { status: 'unavailable', signIn }],
  ['is read for the first time', null, LOST],
]) test(`the settings of a service stay open, with what is not saved, when its connection ${what}`, () => {
  const { redraw, find, ticks } = openPage({ state: before });
  find('[data-mcp-settings]').open = true;
  find('[value=left]').checked = false;
  find('[name=timeoutSeconds]').value = '900';
  redraw({ state: after });
  assert.equal(find('[data-mcp-settings]').open, true);
  assert.deepEqual(ticks(), { main: true, left: false, right: true });
  assert.equal(find('[name=timeoutSeconds]').value, '900');
});

test('a tick that is not saved stays with its Agent when the list of Agents changes', () => {
  const { redraw, find, ticks } = openPage({ state: CONNECTED });
  find('[value=left]').checked = false;
  redraw({ state: CONNECTED, agents: [{ id: 'new', name: 'new' }, ...AGENTS] });
  assert.deepEqual(ticks(), { new: true, main: true, left: false, right: true });
  redraw({ state: CONNECTED, agents: AGENTS.filter(agent => agent.id !== 'left') });
  assert.deepEqual(ticks(), { main: true, right: true }, 'nobody else takes over the tick of an Agent that is gone');
});

test('an application typed in for the sign-in stays when the connection drops', () => {
  const { redraw, find } = openPage({ state: { ...CONNECTED, signIn } });
  find('[data-mcp-app]').open = true;
  find('[name=clientId]').value = 'my-app';
  redraw({ state: { ...LOST, signIn } });
  assert.equal(find('[data-mcp-app]').open, true);
  assert.equal(find('[name=clientId]').value, 'my-app');
});

test('a changed saved registration does not retain the secret of the previous client', () => {
  const app=(clientId,hasSecret=false)=>({ ...CONNECTED,signIn:{...signIn,clientId,hasSecret} });
  const {redraw,find}=openPage({state:app('first')});
  find('[name=clientSecret]').value='draft';
  redraw({state:{...app('first'),status:'reconnecting'}});
  assert.equal(find('[name=clientSecret]').value,'draft');
  redraw({state:app('second')});
  assert.equal(find('[name=clientSecret]').value,'');
  find('[name=clientSecret]').value='new value';
  redraw({state:app('second',true)});
  assert.equal(find('[name=clientSecret]').value,'');
});
