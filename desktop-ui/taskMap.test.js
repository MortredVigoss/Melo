import test from 'node:test';
import assert from 'node:assert/strict';
import {taskTimeline,modulesAt,taskLayout} from './taskMap.js';
import {EXECUTION_MODULES} from '../src/shared/executionScene.js';

const at = s => new Date(100000+s*1000).toISOString();
const record=(module,id,status='completed',start=1,end=3)=>({module,id,status,startedAt:at(start),finishedAt:at(end)});
test('Only this run’s observed modules appear on the task map. Replaying never writes into a receipt',()=>{
 const scene={runId:'r',chatId:'a',startedAt:at(0),finishedAt:at(8),operations:[
   record('files','a'),record('files','b','completed',2,4),record('tools','queue','queued'),
   {...record('search','other'),runId:'older'}, {...record('search','wrong'),chatId:'b'},
   record('search','pending','waiting'),record('tools','later','completed',9,10)
 ],pipeline:[record('compute','summary','completed',4,6),record('create','model','completed',6,8),record('create','reply:render')]};
 const before=JSON.stringify(scene), timeline=taskTimeline(scene,EXECUTION_MODULES);
 assert.deepEqual(modulesAt(timeline,0),[]);
 assert.deepEqual(modulesAt(timeline,2500).map(n=>n.ids),[['a','b']]);
 assert.deepEqual(modulesAt(timeline,5000).map(n=>[n.id,n.active]),[['files',false],['compute',true]]);
 assert.deepEqual(modulesAt(timeline).map(n=>n.ids),[['a','b'],['summary'],['model']]);
 assert.equal(JSON.stringify(scene),before);
});
test('No predicted steps, unknown labels or future failure in a replay',()=>{
 const scene={startedAt:at(0),finishedAt:at(4),operations:[record('tools','run','failed'),record('mystery','unknown')]};
 const timeline=taskTimeline(scene,EXECUTION_MODULES);
 assert.equal(modulesAt(timeline,1200)[0].failed,false);
 assert.equal(modulesAt(timeline)[0].failed,true);
 assert.equal(modulesAt(timeline).length,1);
 assert.deepEqual(modulesAt(taskTimeline(null,EXECUTION_MODULES)),[]);
 assert.ok(modulesAt(taskTimeline({operations:[{id:'a',module:'files',status:'running'}]},EXECUTION_MODULES))[0].active);
});
test('One through five modules stay independently selectable across desktop and phone',()=>{
 for(const w of [300,360,500,600,1000])for(let n=1;n<=5;n++){
   const points=taskLayout(n,w,294);
   assert.equal(points.length,n);
   points.forEach(({x,y},i)=>{
     assert.ok(x>36&&x<w-36&&y>30&&y<252);
     for(const p of points.slice(i+1))assert.ok(Math.hypot(p.x-x,p.y-y)>80);
   });
 }
});

test('All task nodes use only the three approved hues on both clients', async()=>{
 const {visualColor}=await import('../src/shared/visualTokens.js');
 assert.deepEqual(Object.fromEntries(EXECUTION_MODULES.map(({id})=>[id,visualColor('execution-'+id)])),{
   files:'#c49a59',search:'#c49a59',compute:'#804ba1',tools:'#804ba1',create:'#e28242'
 });
});
