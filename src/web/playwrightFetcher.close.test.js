import test from 'node:test';
import assert from 'node:assert/strict';
import {waitForOwnedSessionExit} from './playwrightFetcher.js';
test('close waits for its daemon while leaving other session ownership alone',async()=>{
 let time=0,reads=0;const own='melo-pdf-p123-12345678';
 await waitForOwnedSessionExit(own,{uid:501,now:()=>time,wait:async ms=>{time+=ms;},read:async()=>{
  reads++;return '2 501 node /cliDaemon.js melo-search-p123-12345678\n'+(reads<3?'3 501 node /cliDaemon.js '+own:'');
 }});
 assert.equal(reads,3);assert.equal(time,100);
});
test('unresponsive daemon reports closure failure within the configured wait',async()=>{
 let time=0;
 await assert.rejects(waitForOwnedSessionExit('melo-pdf-p123-12345678',{uid:501,timeoutMs:100,now:()=>time,wait:async ms=>{time+=ms;},read:async()=> '3 501 node /cliDaemon.js melo-pdf-p123-12345678'}),/did not finish closing/);
 assert.equal(time,100);
});

test('failed CLI close signals only the matching daemon of the current user and confirms exit', async () => {
  const name = 'melo-pdf-p123-12345678';
  const signals = [];
  let reads = 0;
  await waitForOwnedSessionExit(name, {
    uid: 501, wait: async () => {},
    read: async () => [
      '11 502 node /cliDaemon.js ' + name,
      '12 501 node /cliDaemon.js melo-search-p123-87654321',
      ...(reads++ < 2 ? ['13 501 node /cliDaemon.js ' + name] : []),
    ].join('\n'),
    terminate: pid => signals.push(pid),
  });
  assert.deepEqual(signals, [13]);
  assert.equal(reads, 3);
});
