import test from 'node:test';
import assert from 'node:assert/strict';
import {runAgentTeam} from '../testSupport/directAgentFixture.js';
import {normalizeCapabilities} from '../domain/agent/capabilities.js';
import {normalizeAgentProfile} from '../state/agentProfiles.js';
import {createRequestContext} from '../runtime/requestContext.js';
import {runWithRequestContext} from '../runtime/requestScope.js';
import {capabilityScopeForProfile, withElevationSurface} from '../domain/agent/capabilityScope.js';

async function measure(toolIds, extraTools = [], {parentTools, requestToolPolicy, expectedTools=toolIds} = {}) {
  const members = ['research','builder','reviewer'];
  const caps = normalizeCapabilities({readFiles:true,network:true,delegate:true,mcpServers:['playwright'],connectors:['custom']});
  const agentProfiles = Object.fromEntries(members.map(id=>[id,{...normalizeAgentProfile(id,{}),capabilities:caps}]));
  const scope = capabilityScopeForProfile({id:'main',capabilities:caps});
  const context = Object.freeze({...createRequestContext(), requestToolPolicy, capabilityScope:withElevationSurface({...scope,allowedToolIds:parentTools},true)});
  let active = 0, peak = 0;
  const starts = [];
  const team = await runWithRequestContext(context, () => runAgentTeam({
    plan:{members,mode:'parallel',concurrency:2},task:'read two facts',config:{model:'fixture'},
    workspacePath:context.home,agentProfiles,capabilities:caps,allowedToolIds:toolIds,extraTools,
    run:async({roleId,allowedToolIds})=>{
      peak = Math.max(peak,++active);
      starts.push({roleId,active,allowedToolIds});
      await new Promise(resolve => setImmediate(resolve));
      --active;
      return {ok:true,output:'checked'};
    }
  }));
  assert.equal(team.ok,true);
  assert.equal(starts.length,3);
  assert.equal(starts.at(-1).roleId,'reviewer');
  assert.equal(starts.at(-1).active,1);
  for (const row of starts) assert.deepEqual(row.allowedToolIds,expectedTools);
  return peak;
}

test('parallel research stays concurrent when installed MCP and connector tools are not callable', async () => {
  assert.equal(await measure(['file_read']),2);
});

test('a callable MCP tool keeps the exclusive lease even when the remote tool advertises a read-only hint', async () => {
  const id='mcp:playwright:inspect';
  assert.equal(await measure(['file_read',id],[{id,readOnly:true}]),1);
});

test('a potential file write via approval or an unknown connector effect still requires a writer lease', async () => {
  assert.equal(await measure(['file_read','file_write']),1);
  const id='custom-connector';
  assert.equal(await measure(['file_read',id],[{id,capability:null,readOnly:true}]),1);
});

test('parent scope and turn restrictions narrow the real member tool list before lease selection', async () => {
  const id='mcp:playwright:inspect';
  const offered=['file_read',id], tools=[{id,capability:'network'}], expectedTools=['file_read'];
  assert.equal(await measure(offered,tools,{parentTools:expectedTools,expectedTools}),2);
  assert.equal(await measure(offered,tools,{requestToolPolicy:{fetchForbidden:true},expectedTools}),2);
});
