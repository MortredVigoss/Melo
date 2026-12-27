import { douyinVideoUrl } from '../../shared/agent/media/publicPlatforms.js';
import mediaEndpoints from '../shared/publicMediaEndpoints.json' with { type: 'json' };
import {PUBLIC_MEDIA_SERVER} from '../../shared/agent/media/publicPlatforms.js';
/**
 * MCP server manager.
 *
 * Manages the lifecycle of MCP server connections defined in user config.
 * Registers discovered tools into the dedicated MCP registry
 * (`src/tools/mcpRegistry.js`, design F3) with a `mcp:` prefix; the chat
 * runner merges them per agent whitelist at prepare time — they are never
 * placed in the global tool registry.
 *
 * Config shape (stored in melo config under `mcpServers`):
 * {
 *   "my-server": {
 *     "command": "npx",
 *     "args": ["-y", "@some/mcp-server"],
 *     "env": { "API_KEY": "..." },
 *     "inheritEnv": ["NAME"],
 *     "network": false,
 *     "sessions": "chat",
 *     "timeoutSeconds": 900,
 *     "disabled": false
 *   }
 * }
 *
 * `network`: true for a server that goes online (it then needs the Agent's network permission), false for one
 * that works on this computer only. Without it nobody knows, so a message that says to stay offline blocks it.
 * `sessions: "chat"`: every chat gets a connection of its own, for servers that keep state between calls.
 * `timeoutSeconds`: how long one call may stay silent (callTime.js).
 *
 * A server gets basic variables (src/runtime/childEnvironment.js), the values in
 * `env`, and the variables of Melo's own environment that `inheritEnv` names.
 *
 * Tool IDs registered from MCP follow the format: `mcp:<serverName>:<toolName>`
 */

import { SdkErrorCode } from '@modelcontextprotocol/client';
import { readPublicPost } from './publicPost.js';
import { socialSearch } from './socialSearch.js';
import { socialLogin } from './socialLogin.js';
import { socialSpec } from './socialPresets.js';
import { startSocialHost } from './socialHost.js';
import { socialSource } from './socialResult.js';
import { readFile } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { join, resolve } from 'node:path';
import { McpStdioClient, httpEndpoint, mcpResultToToolResult, serverEnvironment } from './client.js';
import { McpConnection, ChatConnections } from './connection.js';
import { connectionProblem, withoutGiven } from './connectionProblem.js';
import { callSeconds } from './callTime.js';
import { sharedHost } from './sharedHost.js';
import { readDefinition } from './toolDefinition.js';
import { ServerSignIn, SignInRequired } from './login/serverSignIn.js';
import { SignInStore } from './login/signInStore.js';
import { registerMcpTool, unregisterMcpTool, unregisterMcpServer, getMcpTool, getAllMcpTools, mcpFunctionName } from '../tools/mcpRegistry.js';
import { getMeloHome } from '../config.js';
import { formatMcpToolId, isValidMcpServerId } from './toolId.js';
import { buildEffectiveMcpServers } from './presets.js';
export { getBuiltinMcpPresets, buildEffectiveMcpServers, usableMcpServerIds } from './presets.js';

/**
 * Resolve the **default working directory** for a per-server MCP child
 * process: `<MELO_HOME>/desktop/mcp-workspace/<server>/`.
 *
 * NOTE — this is *not* a sandbox.  A child process can still read /
 * write any path it has OS-level permission to via absolute paths,
 * `..`, or fs APIs.  The cwd lowers the default landing spot for
 * artefacts the server creates without an explicit path; real access
 * control is enforced by the three other layers (see config.js):
 * global enable flag, per-agent whitelist, per-call approval.
 *
 * Path safety: server-name segments are sanitised so a name like
 * `../../etc/passwd` can't escape the mcp-workspace root.  Any of the
 * following inputs collapse to the fallback `mcp-server`:
 *   - non-string / null / undefined
 *   - empty / whitespace-only
 *   - `.` or `..` after the regex sweep
 * After sanitisation we re-`resolve` the joined path and assert it's
 * still inside the workspace root; anything that isn't (defence in
 * depth) also falls back to `mcp-server`.
 *
 * Captured at connect time so a mid-flight `MELO_HOME` flip can't
 * desync (CLAUDE.md §6).
 */
export function mcpServerWorkspaceDir(serverName) {
  const home = getMeloHome();
  const root = join(home, 'desktop', 'mcp-workspace');
  const fallback = join(root, 'mcp-server');

  const raw = typeof serverName === 'string' ? serverName : '';
  const trimmed = raw.trim();
  if (!trimmed) return fallback;

  const sanitised = trimmed.replace(/[^A-Za-z0-9_-]/g, '_');
  // After the regex sweep the leaf must still be a meaningful directory
  // name. Reject empty / dot / dot-dot, but also reject anything that
  // contains no letters or digits (e.g. "..." → "___", "    " → "____",
  // "._.-" → "_____") — those collapse to gibberish dirs we don't want
  // to create.
  if (!sanitised || sanitised === '.' || sanitised === '..') return fallback;
  if (!/[A-Za-z0-9]/.test(sanitised)) return fallback;

  const candidate = resolve(root, sanitised);
  // Defence in depth: even if a future regex tweak lets something odd
  // through, refuse the path unless it actually lives under root.
  const rootWithSep = root.endsWith('/') ? root : `${root}/`;
  if (!candidate.startsWith(rootWithSep)) return fallback;
  return candidate;
}

// serverName → its one owner, from the first handshake on and across interruptions. The configuration snapshot
// tells a changed server from an unrelated settings update, even mid-handshake.
// { controller, config, cwd, connection, ready, skipped: tools left out because of their definition }
const _entries = new Map();
// serverName → connecting | connected | reconnecting | unavailable | disconnected
const _states = new Map();
// serverName → names a failed server asked for and was not given.
const _missing = new Map();
// serverName → why it is not connected ({kind, status, detail}, connectionProblem.js), until it is.
const _problems = new Map();
// serverName → its configuration as last given. What only changes how it is used takes effect without connecting again.
const _configs = new Map();
const connectionOf = ({ timeoutSeconds: _time, ...config }) => config;
/** The time one call of this server may stay silent, changed in the settings. */
export function setMcpCallTime(name, timeoutSeconds) {
  if (_configs.has(name)) _configs.set(name, { ..._configs.get(name), timeoutSeconds });
}
const missingNote = names => names.length ? ` Not passed to this server: ${names.join(', ')}. Add the name to "inheritEnv" of this server in config.json, or set a value in its "env".` : '';
export function platformLogin(id, action) {
  const entry = socialSpec(id) && _entries.get(id);
  if(!entry?.connection.connected) throw new Error('This platform service is not connected.');
  const cookiePath=join(entry.cwd,'cookies.json');
  return socialLogin(entry.connection,id,action,async()=>{
    try { return /(?:^|[;\s"'])sessionid(?:_ss)?=[^;\s"']+/i.test(await readFile(cookiePath,'utf8')); }
    catch {return false;}
  });
}

// serverName → the sign-in of a remote server, kept while the server is configured, connected or not. A server
// with an Authorization header of its own needs none.
const _signIns = new Map();
const _signInStores = new Map(); // home → SignInStore
function signInOf(name, config) {
  let url;
  try { url = config.url && !socialSpec(name) && !new Headers(config.headers || {}).has('authorization') ? httpEndpoint(config.url).href : null; } catch { url = null; }
  const previous = _signIns.get(name);
  if (!url) { previous?.cancel(); _signIns.delete(name); return null; }
  const home = getMeloHome();
  if (!_signInStores.has(home)) _signInStores.set(home, new SignInStore(home));
  const store = _signInStores.get(home);
  const same = previous?.url === url && previous.store === store;
  if (!same) previous?.cancel();
  const signIn = same ? previous : new ServerSignIn({ name, url, store });
  // With the configuration of the last connection. Signing out does not bring back a service the user disconnected.
  signIn.onChange = async ({ signedIn }) => { if (signedIn || _states.get(name) !== 'disconnected') await connectMcpServer(name, _configs.get(name) || config); };
  _signIns.set(name, signIn);
  return signIn;
}
/** One step of a sign-in, asked for in the settings: start, cancel, sign-out, or app (the user's own registration). */
export async function mcpSignIn(name, { action, clientId, clientSecret, scope } = {}, { language } = {}) {
  const signIn = _signIns.get(name);
  if (!signIn) throw new Error('This service has no sign-in.');
  if (action === 'start') return signIn.start({ language });
  if (action === 'cancel') signIn.cancel();
  else if (action === 'sign-out') return signIn.signOut();
  else if (action === 'app') return signIn.useApp({ clientId, clientSecret, scope });
  else throw new Error('Unknown sign-in step.');
  return {};
}
/** The connection states together with what the settings page shows about signing in. */
export async function mcpServerStates() {
  const states = mcpConnectionStates();
  await Promise.all(Object.entries(states).map(async ([id, state]) => {
    try { const signIn = await _signIns.get(id)?.view(); if (signIn) state.signIn = signIn; }
    catch (error) { state.signIn = { status: 'needed', problem: 'storage' }; console.warn(`[mcp] ${id}: saved sign-in not readable (${error.message})`); }
  }));
  return states;
}

const toolsOf = id => getAllMcpTools().filter(tool => tool.id.startsWith(`mcp:${id}:`));
export function mcpConnectionStates() {
  return Object.fromEntries([..._states].map(([id,status])=>[id,{status,missingVariables:_missing.get(id) || [],
    problem:status === 'connected' ? null : _problems.get(id) || null, tools:toolsOf(id).map(t=>t.functionName),skippedTools:_entries.get(id)?.skipped || []}]));
}
/** Ask quiet servers whether they are still there, so that the states above are true. Waits at most `patience`. */
export async function checkMcpConnections({patience=2000} = {}) {
  let timer;
  await Promise.race([Promise.all([..._entries.values()].filter(entry=>entry.opened).map(entry=>entry.connection.check())),
    new Promise(resolve=>{timer=setTimeout(resolve,patience);})]);
  clearTimeout(timer);
}

// ─── Connect a single server ──────────────────────────────────────────────────

/**
 * Connect to one MCP server, discover its tools, and register them.
 *
 * @param {string} serverName
 * @param {{ command: string, args?: string[], env?: Object, disabled?: boolean }} serverConfig
 * @param {{ reuse?: boolean }} [options] Reconciliation may reuse an existing connection.
 * @returns {Promise<{ connected: boolean, toolCount: number, error?: string }>}
 */
export async function connectMcpServer(serverName, serverConfig, {reuse=false} = {}) {
  // Refuse server ids that don't match `[A-Za-z0-9_-]+`.  Codex
  // 2026-04-28 audit: a server named `safe:evil` produced
  // `mcp:safe:evil:<tool>` tool ids that the agent-whitelist parser
  // misattributed to server `safe`, granting access to a different
  // server's tools.  Pinning the contract at connect time blocks the
  // attack at its earliest reachable surface; bootstrapMcpServers
  // also filters them out + warns so this branch is mostly defensive.
  if (!isValidMcpServerId(serverName)) {
    return {
      connected: false,
      toolCount: 0,
      error: `invalid server id "${serverName}" — must match [A-Za-z0-9_-]+`,
    };
  }

  if (serverConfig.disabled) {
    // Codex 🔴 audit 2026-04-28: a previously-running server that
    // flips to disabled=true must actually be stopped — otherwise the
    // child process keeps going and its mcp:<name>:* tools stay
    // registered, so any agent already on the whitelist can still
    // call them. Disconnect-then-skip closes that gap.
    if (_entries.has(serverName)) {
      disconnectMcpServer(serverName);
    }
    return { connected: false, toolCount: 0, error: 'disabled' };
  }

  // Pin the server's *default* working directory under the per-server
  // subtree so artefacts it writes without an explicit path land in
  // a predictable spot (see mcpServerWorkspaceDir for details — this
  // is not a sandbox).  Real access control comes from the per-agent
  // whitelist + the per-call approval modal.  `serverConfig.cwd: null`
  // opts out (e.g. for an MCP that genuinely needs to operate on the
  // user's full workspace).
  let cwd = serverConfig.cwd;
  if (cwd === undefined) {
    cwd = mcpServerWorkspaceDir(serverName);
  }
  const previous = _entries.get(serverName);
  _configs.set(serverName, structuredClone(serverConfig));
  if (reuse && previous && previous.cwd === cwd && isDeepStrictEqual(connectionOf(previous.config), connectionOf(serverConfig))) {
    if (!previous.opened) return previous.ready;
    return previous.connection.link().then(() => ({connected:true,toolCount:toolsOf(serverName).length}),
      error => ({connected:false,toolCount:0,error:withoutGiven(error.message,serverConfig)}));
  }
  if (previous) closeServer(serverName);

  if (cwd) {
    try { mkdirSync(cwd, { recursive: true }); } catch (err) {
      // mkdir failure isn't fatal; the spawn will surface a more specific
      // error if the path is genuinely unusable.
      process.stderr.write(`[mcp:${serverName}] failed to prepare cwd ${cwd}: ${err?.message || err}\n`);
    }
  }

  const builtinMedia = serverName===PUBLIC_MEDIA_SERVER;
  if(builtinMedia && (serverConfig.builtinPublicMedia!==true || Object.keys(serverConfig).some(k=>k!=='builtinPublicMedia')))
    return {connected:false,toolCount:0,error:'Reserved public media service ID.'};
  const entry = {controller:new AbortController(), config:structuredClone(serverConfig), cwd, opened:false, skipped:[]};
  _entries.set(serverName,entry);
  _missing.delete(serverName);
  entry.ready = openMcpServer(serverName,entry,builtinMedia);
  return entry.ready;
}

async function openMcpServer(serverName,entry,builtinMedia) {
  const {controller:owner, config:serverConfig, cwd} = entry;
  const managed = socialSpec(serverName);
  const current = () => _entries.get(serverName) === entry && !owner.signal.aborted;
  const signIn = signInOf(serverName,serverConfig);
  const program = serverConfig.sharedHost ? sharedHost({...serverConfig,cwd,name:serverName,env:serverEnvironment(serverConfig)},owner.signal) : null;

  // One connected client. Every reconnect and every chat with its own connection comes through here.
  const open = async ({signal,onClosed},onToolsChanged) => {
    let host, localTransport=program?.open();
    if (managed) {
      if (serverConfig.managedSocial !== serverName || serverConfig.command || serverConfig.url) throw new Error('Reserved social reader id.');
      host=await startSocialHost(serverName,cwd,{signal,onExit:onClosed});
    }
    signal.throwIfAborted();
    if(builtinMedia){
      const {openPublicMediaTransport}=await import('./publicMediaServer.js');
      localTransport=await openPublicMediaTransport();
      if(signal.aborted){await localTransport.close();throw new Error('Connection superseded');}
    }
    const client=new McpStdioClient({...serverConfig,...host,localTransport,signIn,managed:!!managed,cwd,name:serverName,onClose:onClosed,
      onToolsChanged:onToolsChanged && (()=>onToolsChanged(client).catch(onClosed))});
    signal.addEventListener('abort',()=>{ void client.disconnect().catch(()=>{}); },{once:true});
    try { await client.connect(); }
    catch(error) {
      // What the server printed before it stopped may still be on its way.
      await new Promise(resolve=>setImmediate(resolve));
      host?.stop();
      throw Object.assign(error instanceof Error ? error : new Error(String(error)),{missingVariables:client.missingVariables(error?.message),printed:client.stderrTail});
    }
    return client;
  };

  let revision=0;
  // Definitions as the server last sent them. A tool that did not change keeps its object, so a turn that already
  // holds it can go on after the connection was opened again.
  const definitions=new Map();
  const refresh = async client => {
    const rev = ++revision;
    const items = await client.listTools();
    if (!current() || rev !== revision) return;
    const offered=new Set(), skipped=[];
    for (const item of items) {
      if (managed && !managed.tools.includes(item?.name)) continue;
      let {definition,problem}=readDefinition(item);
      if(!problem) try {
        const tool=buildMcpTool(serverName,definition,calls,!!managed,builtinMedia);
        if(offered.has(tool.id)) problem='Another tool of this server has the same name.';
        else {
          offered.add(tool.id);
          if(getMcpTool(tool.id) && isDeepStrictEqual(definitions.get(tool.id),definition)) continue;
          const run=tool.run;
          tool.run=(args,ctx)=> current() && getMcpTool(tool.id)?.run === tool.run
            ? run(args,ctx) : {ok:false,error:'MCP_TOOL_UNAVAILABLE',output:'This tool is no longer available.',meta:{executionStarted:false}};
          unregisterMcpTool(tool.id);
          registerMcpTool(tool);
          definitions.set(tool.id,definition);
        }
      } catch(error) { problem=error.message; }
      if(problem) skipped.push({name:String(item?.name ?? '').slice(0,128),reason:String(problem).slice(0,300)});
    }
    for(const tool of toolsOf(serverName)) if(!offered.has(tool.id)) { unregisterMcpTool(tool.id); definitions.delete(tool.id); }
    entry.skipped=skipped;
    if(skipped.length) console.warn(`[mcp] ${serverName}: left out ${skipped.map(({name,reason})=>`${name || '(no name)'} (${reason})`).join(', ')}`);
  };

  const connection = entry.connection = new McpConnection({signal:owner.signal, ready:refresh,
    open:link=>open(link,refresh), onState:(state,error)=>{
      if(!current()) return;
      _states.set(serverName,state);
      if(state==='connected') _problems.delete(serverName);
      else if(state==='unavailable') _problems.set(serverName,error ? connectionProblem(error,serverConfig,error.printed) : {kind:'lost'});
    }});
  const chats = serverConfig.sessions==='chat'
    ? new ChatConnections(ended=>new McpConnection({signal:AbortSignal.any([owner.signal,ended]),open:link=>open(link),revive:false}),owner.signal)
    : null;
  const lineFor = chatId => chats && chatId ? chats.for(String(chatId)) : connection;
  const calls = {
    network: serverConfig.url ? true : serverConfig.network,
    callTool: (name,args,signal,{readOnly,chatId} = {}) => lineFor(chatId).callTool(name,args,signal,{readOnly,seconds:callSeconds(_configs.get(serverName))}),
    missingVariables: text => connection.client?.missingVariables(text) || [],
  };

  try {
    await connection.link();
    entry.opened=true;
    return {connected:true,toolCount:toolsOf(serverName).length};
  } catch(error) {
    const missing=error?.missingVariables || [];
    // A server that never started is not kept: reloading or connecting again starts afresh.
    const problem=connectionProblem(error,serverConfig,error?.printed);
    if(current()) { closeServer(serverName); _states.set(serverName,'unavailable'); _missing.set(serverName,missing); _problems.set(serverName,problem); }
    return {connected:false,toolCount:0,problem,error:withoutGiven(error?.message || String(error),serverConfig)+missingNote(missing)};
  }
}

// ─── Disconnect a single server ───────────────────────────────────────────────

/**
 * Disconnect from a server and unregister its tools. It stays off: a sign-in in progress ends, so that finishing
 * it in the browser does not bring the server back.
 * @param {string} serverName
 */
export function disconnectMcpServer(serverName) {
  _signIns.get(serverName)?.cancel();
  closeServer(serverName);
}
function closeServer(serverName) {
  const owner=_entries.get(serverName);
  _entries.delete(serverName);
  _states.set(serverName,'disconnected');
  _problems.delete(serverName);
  owner?.controller.abort();

  // Unregister all tools belonging to this server (mcpRegistry only —
  // they were never in the global registry).
  try { unregisterMcpServer(serverName); } catch {}
}

// ─── Bootstrap all servers from config ───────────────────────────────────────

/**
 * Pure half of the bootstrap reconciler.  Decides which currently-active
 * server names should be disconnected because they're no longer in the
 * effective config (or are now flagged disabled).  No I/O of its own —
 * the caller hands in the `disconnect` side-effect (production passes
 * `disconnectMcpServer`; tests pass a spy).
 *
 * @param {Object} opts
 * @param {Object<string, Object>} opts.effective    server-name → serverConfig
 * @param {string[]}                opts.activeNames currently-connected names
 * @param {(name: string) => void}  opts.disconnect  side-effect; called for
 *                                                   each stale name
 * @returns {Array<{name: string, reason: 'removed'|'disabled'}>}
 */
export function reconcileMcpLifecycle({ effective = {}, activeNames = [], disconnect }) {
  const stale = [];
  for (const name of activeNames) {
    const cfg = effective[name];
    if (!cfg) {
      stale.push({ name, reason: 'removed' });
      if (typeof disconnect === 'function') disconnect(name);
    } else if (cfg.disabled) {
      stale.push({ name, reason: 'disabled' });
      if (typeof disconnect === 'function') disconnect(name);
    }
  }
  return stale;
}

/**
 * Bring the running MCP fleet into agreement with the config.  Acts as a
 * lifecycle reconciler — Codex 🔴 audit 2026-04-28 caught that the
 * previous version only *added* connections from the effective map, so
 * toggling a server off (or removing it from `mcpServers`) didn't stop
 * the running process or unregister its tools, and any agent already on
 * its whitelist could keep calling.
 *
 * The current contract:
 *
 *   1. Compute the effective (built-in presets ∪ user-configured) map.
 *   2. For every currently-connected server name that is either
 *      missing from the effective map OR present-but-disabled, call
 *      `disconnectMcpServer`. That kills the child process AND
 *      unregisters its `mcp:<server>:*` tools so the agent dispatcher
 *      sees nothing to call.
 *   3. For every effective entry, call `connectMcpServer` (which has
 *      its own disabled / already-running guards).
 *
 * Agents' `enabledMcpServerIds` whitelists stay untouched on purpose —
 * they're stale authorisations the user can revoke through the UI; the
 * tools themselves are gone, so a stale entry can't actually be
 * exercised until the global toggle comes back on.
 *
 * @param {Object} mcpServers  - map of serverName → serverConfig
 * @param {Object} [flags]     - feature flags (enable*Mcp)
 * @returns {Promise<Object>}  - map of serverName → connection result
 *                               (disconnected entries report
 *                               `{ connected: false, error: 'removed' }`
 *                               or `'disabled'`)
 */
export async function bootstrapMcpServers(mcpServers = {}, flags = {}) {
  const rawEffective = buildEffectiveMcpServers(mcpServers, flags);

  // Phase 0 — strip entries whose server id violates the contract so
  // they never reach connectMcpServer / the auth surface / the tool
  // registry.  Codex 2026-04-28 audit: a `safe:evil` user-config
  // entry would have masqueraded as `safe` once concatenated into
  // tool ids.  Surfacing the rejection on stderr (not throwing) so a
  // bad config entry doesn't kill the whole boot — the rest of the
  // fleet still comes up.
  const effective = {};
  const results = {};
  for (const [name, cfg] of Object.entries(rawEffective)) {
    if (!isValidMcpServerId(name)) {
      process.stderr.write(
        `[mcp] skipping server "${name}": id must match [A-Za-z0-9_-]+ ` +
        `(rename in config.mcpServers)\n`,
      );
      results[name] = {
        connected: false,
        toolCount: 0,
        error: `invalid server id "${name}"`,
      };
      continue;
    }
    effective[name] = cfg;
  }

  // A sign-in in progress ends with its server, so that it cannot bring the connection back.
  for (const [name, signIn] of _signIns) if (!effective[name] || effective[name].disabled) { signIn.cancel(); _signIns.delete(name); }

  // Phase 1 — reap stale connections.  reconcileMcpLifecycle is the
  // pure half: it inspects effective vs the snapshot of active names
  // and asks the caller to disconnect each stale entry.  We pass
  // disconnectMcpServer as the side-effect, and the helper returns
  // a list of {name, reason} so we can populate `results` uniformly.
  const stale = reconcileMcpLifecycle({
    effective,
    activeNames: [..._entries.keys()],
    disconnect: disconnectMcpServer,
  });
  for (const { name, reason } of stale) {
    results[name] = { connected: false, toolCount: 0, error: reason };
  }

  // Keep handles captured by active turns usable across unrelated changes.
  // Explicit, individual connect requests still start a fresh session.
  await Promise.all(
    Object.entries(effective).map(async ([name, cfg]) => {
      results[name] = await connectMcpServer(name, cfg, {reuse:true});
    }),
  );
  return results;
}

/**
 * Disconnect all active MCP servers.
 */
export function shutdownMcpServers() {
  for (const name of [..._entries.keys()]) {
    disconnectMcpServer(name);
  }
}

/**
 * Return all active server names.
 * @returns {string[]}
 */
export function getActiveMcpServers() {
  return [..._entries].filter(([,entry])=>entry.opened && entry.connection.connected).map(([name])=>name);
}

// ─── Build a Melo Tool object wrapping an MCP tool ────────────────────────────

// Exported so unit tests can pin the security-relevant defaults
// (requiresPermission, category) without spawning an MCP server.  The
// `client` parameter is only used inside the `run` callback, so callers
// in tests can pass a stub.
export function buildMcpTool(serverName, mcpTool, client, managed = false, builtinMedia = false) {
  // Use the canonical writer so a malformed serverName can't reach
  // toolRegistry as `mcp:<bad>:<tool>` and confuse the auth parser
  // later.  Throws if serverName violates [A-Za-z0-9_-]+; production
  // callers (connectMcpServer) gate on the same check upstream so
  // this throw is unreachable on the happy path.
  const toolId = formatMcpToolId(serverName, mcpTool?.name);
  // Normalise the MCP inputSchema to our parametersSchema format
  const parametersSchema = mcpTool.inputSchema || { type: 'object', properties: {} };
  // Only Melo-owned readers are known safe to replay. A service's hint is
  // useful for display but is not authority to send the same request twice.
  const replaySafe = builtinMedia || managed;
  const readOnly = replaySafe || mcpTool.annotations?.readOnlyHint === true;

  return {
    id: toolId,
    name: `${serverName}/${mcpTool.name}`,
    // Readable wire name for the model (F3); the registry re-derives it on
    // registration, this is only so unregistered fixtures carry it too.
    functionName: mcpFunctionName(serverName, mcpTool?.name),
    description: (mcpTool.description || `MCP tool from ${serverName}`) + (managed && mcpTool.name.startsWith('search_') ? ' Search results are candidates; open get_feed_detail or get_video_detail before citing the content.' : managed ? ' A video description is not a transcript. If the post needs a sign-in, report that limit.' : ''),
    category: 'mcp',
    readOnly, replaySafe,
    ...((managed || builtinMedia || client?.network===true) ? {capability:'network'} : client?.network===false ? {localOnly:true} : {}),
    ...((managed || builtinMedia) ? {searchDiscovery:mcpTool.name.startsWith('search_')} : {}),
    parametersSchema,
    // MCP tools require permission unless they're clearly read-only
    requiresPermission: !(managed || builtinMedia),
    isConcurrencySafe: false,
    // The connection keeps the time of a call: only it hears that a slow tool is still at work. Melo's own readers
    // are quick and keep the general limit.
    ...((managed || builtinMedia) ? {} : {timeout: Infinity}),

    async run(args, context = {}) {
      if(managed && serverName==='melo-douyin' && mcpTool.name!=='search_videos' &&
        !/^\d{8,25}$/.test(args?.video || '') && !/^https?:\/\/(?:[a-z0-9-]+\.)*(?:douyin|iesdouyin)\.com\//i.test(args?.video || ''))
        return {ok:false,error:'INVALID_PLATFORM_URL',output:'Use a Douyin work ID or a Douyin URL.'};
      const started=Date.now();
      let publicUrl;
      if(managed && mcpTool.name==='get_video_detail' && args?.video) publicUrl=/^\d+$/.test(args.video)?douyinVideoUrl(args.video):args.video;
      if(managed && mcpTool.name==='get_feed_detail' && /^[a-f0-9]{24}$/i.test(args?.feed_id || '') && !args?.load_all_comments)
        publicUrl=mediaEndpoints.xiaohongshuNote+args.feed_id+(args.xsec_token?'?xsec_token='+encodeURIComponent(args.xsec_token):'');
      if(publicUrl){
        const item=await readPublicPost(publicUrl, {signal:context.signal});
        if(item) return {ok:true,output:JSON.stringify({...item,comments:'not_verified'}),completionSources:[item],evidenceTrail:[{tier:'public-page',outcome:'ok',method:serverName,reason:item.kind,latencyMs:Date.now()-started}]};
      }
      // Explicit XHS comment expansion bypasses the caption-only public shortcut.
      let raw;
      try { raw=await client.callTool(mcpTool.name,args,context.signal,{readOnly:replaySafe,chatId:context.chatId}); }
      catch(error){context.signal?.throwIfAborted();
        if(!managed && error instanceof SignInRequired) return {ok:false,error:'MCP_SIGN_IN_REQUIRED',meta:{executionStarted:false},
          output:`Nothing was done. ${error.message} Tell the user to sign in to "${serverName}" in Melo: 自定义 → 高级 → MCP 服务 → 登录. Do not ask for a password or a token in the chat.`};
        if(!managed && error.executionStarted===false) return {ok:false,error:'MCP_NOT_REACHED',meta:{executionStarted:false},
          output:`The MCP server "${serverName}" did not take this call, so nothing was done. ${error.message}`};
        if(!managed && error.uncertain) return {ok:false,error:'OPERATION_UNCERTAIN',
          output:`The call was sent to the MCP server "${serverName}", but no usable answer came back (${error.code===SdkErrorCode.RequestTimeout ? `it stayed silent for the whole time one call may take; the user can allow more in Melo: 自定义 → 高级 → MCP 服务` : error.message}). It may or may not have been carried out. Do not send it again and do not get the same effect another way. Check the current state with a read-only tool if there is one; otherwise ask the user to check. Tell the user that the result is unconfirmed.`};
        if(!managed)throw error;
        raw={isError:true,content:[{type:'text',text:'Platform service unavailable. Use an authorized web search for public permalinks and read the actual page before suggesting sign-in.'}]};}
      if(builtinMedia){
        const result=mcpResultToToolResult(raw);
        if(result.ok) result.completionSources=raw.structuredContent?.sources || [];
        return result;
      }
      const list=managed && socialSearch(mcpTool.name,raw);
      if(list) return {...list,evidenceTrail:[{tier:'platform-search',outcome:list.ok?'ok':'fail',method:serverName,reason:list.ok?'snippet':'no-verifiable-items',latencyMs:Date.now()-started}]};
      const result=mcpResultToToolResult(raw);
      // A server may start without its key and only complain when it is used.
      if(!result.ok) result.output+=missingNote(client.missingVariables?.(result.output) || []);
      const source=managed && socialSource(mcpTool.name,raw);
      if(source && result.ok) result.completionSources.push({...source,text:source.text.slice(0,16000),reading:source.text.length>16000?'partial':source.reading});
      if(managed) {
        if(!source && result.ok) return {ok:false,error:'PLATFORM_BODY_UNAVAILABLE',output:'No verifiable detail body was returned. Check sign-in or use another permitted source.'};
        result.evidenceTrail=[{tier:'platform-detail',outcome:result.ok?'ok':'fail',method:serverName,reason:source?.reading || 'unavailable',latencyMs:Date.now()-started}];
      }
      return result;
    },
  };
}
