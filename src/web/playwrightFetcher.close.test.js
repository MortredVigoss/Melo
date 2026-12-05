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
