import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {McpStdioClient} from './client.js';
import {bootstrapMcpServers as boot,connectMcpServer,shutdownMcpServers} from './manager.js';
import {getMcpTool} from '../tools/mcpRegistry.js';
import {executeTool} from '../testSupport/directAgentFixture.js';
import {createRequestContext} from '../runtime/requestContext.js';
import {resolvePermission} from '../tools/permissions.js';
import {listTaskOperations} from '../services/task/operationLedger.js';

const config = () => ({url:'https://example.invalid',cwd:null,headers:{A:'a',B:'b'}});
const key='mcp:a:probe';
function transport(t, {connect,call} = {}) {
  const counts={connect:0,disconnect:0,calls:0};
  const methods=McpStdioClient.prototype;
  t.mock.method(methods,'connect',async () => { counts.connect++; await connect?.(counts.connect); });
  t.mock.method(methods,'disconnect',async () => { counts.disconnect++; });
  t.mock.method(methods,'listTools',async () => [{name:'probe'}]);
  t.mock.method(methods,'callTool',async () => {
    counts.calls++;
    await call?.();
    return {content:[{type:'text',text:'ok'}]};
  });
  t.after(shutdownMcpServers);
  return counts;
}

test('reconciling the fleet preserves unrelated client and tool identities and revokes disabled entries', async t => {
  const counts=transport(t);
  const a=config();
  await boot({a,b:config()});
  const old=getMcpTool(key), b=getMcpTool('mcp:b:probe');
  await boot({a:{...a,headers:{B:'b',A:'a'}}});
  assert.equal(getMcpTool(key),old);
  assert.equal((await old.run({})).ok,true);
  assert.equal((await b.run({})).meta.executionStarted,false);
  assert.deepEqual(counts,{connect:2,disconnect:1,calls:1});
  await boot({a:{...a,disabled:true}});
  assert.equal(getMcpTool(key),null);
  assert.equal((await old.run({})).meta.executionStarted,false);
  assert.equal(counts.disconnect,2);
});

test('concurrent reconciliations share pending work, failed clients retry, explicit reconnect replaces a session',async t=>{
  const ready=Promise.withResolvers(),hold=Promise.withResolvers();
  const counts=transport(t,{connect:async n=>{
    if(n===1){ready.resolve();await hold.promise;throw new Error('fixture connection failure');}
  }});
  const first=boot({a:config()});
  await ready.promise;
  const second=boot({a:config()});
  hold.resolve();
  const results=await Promise.all([first,second]);
  assert.equal(counts.connect,1);
  for(const r of results) assert.equal(r.a.connected,false);
  assert.equal((await boot({a:config()})).a.connected,true);
  const old=getMcpTool(key);
  await connectMcpServer('a',config());
  assert.notEqual(getMcpTool(key),old);
  assert.equal(counts.connect,3);
});

async function task(t) {
  const home=await mkdtemp(join(tmpdir(),'melo-mcp-task-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const run=(tool,id)=>executeTool(tool,{},{
    requestContext:Object.freeze({...createRequestContext({home,chatId:'local',requestId:id}),
      turnBinding:{role:'main',project:null,taskId:'task'}}),
    workspacePath:home,chatId:'local',toolCallId:id,
    sseEmitter:(kind,event)=>{if(kind==='tool_permission')void resolvePermission(event.requestId,true,'once',event.toolId);}
  });
  return {run,records:()=>listTaskOperations('task',home)};
}

test('changed credentials invalidate old handles without leaving a false uncertain task receipt', async t => {
  const counts=transport(t);
  const {run,records}=await task(t);
  const a=config();
  await boot({a});
  const old=getMcpTool(key);
  a.headers.B='new';
  await boot({a});
  assert.equal(counts.connect,2);
  assert.equal(counts.disconnect,1);
  const result=await run(old,'old');
  assert.equal(result.error,'MCP_TOOL_UNAVAILABLE');
  assert.equal(result.meta.executionStarted,false);
  assert.equal(counts.calls,0);
  assert.deepEqual(records(),[]);
  assert.equal((await run(getMcpTool(key),'new')).ok,true);
  assert.equal(counts.calls,1);
});

test('a failure after actual dispatch stays uncertain and is never automatically replayed',async t=>{
  const counts=transport(t,{call:()=>{throw new Error('transport closed after dispatch');}});
  const {run,records}=await task(t);
  await boot({a:config()});
  const tool=getMcpTool(key);
  assert.equal((await run(tool,'first')).ok,false);
  assert.equal(records()[0].uncertain,1);
  assert.equal((await run(tool,'retry')).error,'OPERATION_UNCERTAIN');
  assert.equal(counts.calls,1);
});

test('a superseded handshake cannot register over its replacement when the older transport finishes late', async t => {
  const ready=Promise.withResolvers(), hold=Promise.withResolvers();
  const counts=transport(t,{connect:async n=>{
    if(n===1){ready.resolve();await hold.promise;}
  }});
  const first=boot({a:config()});
  await ready.promise;
  try {
    const second=await boot({a:{...config(),url:'https://replacement.invalid'}});
    assert.equal(second.a.connected,true);
    const fresh=getMcpTool(key);
    hold.resolve();
    assert.equal((await first).a.connected,false);
    assert.equal(getMcpTool(key),fresh);
    assert.equal((await fresh.run({})).ok,true);
    assert.deepEqual(counts,{connect:2,disconnect:1,calls:1});
  } finally { hold.resolve(); }
});
