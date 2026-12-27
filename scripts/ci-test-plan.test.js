import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, readdir} from 'node:fs/promises';
import {appleChecks,localApplePlan,needsPhoneUI,selectionDigest} from './ci-test-plan.js';
import {planTests} from './test-plan.js';
import {discoverRunnableTests} from './test-discovery.js';
import {expandPatterns} from './run-focused-tests.js';

test('the repository has no GitHub test workflows',async()=>{
  const entries=await readdir(new URL('../.github/workflows/',import.meta.url)).catch(error=>{
    if(error.code==='ENOENT')return [];
    throw error;
  });
  assert.deepEqual(entries.filter(name=>/\.ya?ml$/i.test(name)),[]);
});

test('local Apple coverage preserves the file safety group, native checks and selection identity',async()=>{
  const {files}=await discoverRunnableTests();
  const safety=await expandPatterns(['src/safety/*.test.js','src/tools/builtins/phase2a.fileTools.test.js']);
  const select=path=>localApplePlan(planTests([path],files),files);
  const doc=select('README.md');
  assert.deepEqual(doc.required,{mac:[],iphone:[]});
  const full=select('package.json');
  assert.deepEqual(full.required.mac,['nativeShell','swift','iosBuild','macFileSafety','taskReplay']);
  assert.deepEqual(full.local.files,files);
  const one=planTests([safety[0]],files);
  const focused=localApplePlan(one,files);
  assert.deepEqual(focused.local.files,safety);
  assert.deepEqual(one.files,[safety[0]]);
  assert.deepEqual(focused.required,{mac:['macFileSafety'],iphone:[]});
  assert.throws(()=>localApplePlan(one,files.filter(file=>!file.includes('phase2a.fileTools'))),/Incomplete/);
  assert.throws(()=>localApplePlan(one,files,{[safety[0]]:{}}),/Incomplete/);
  assert.notEqual(selectionDigest(full.local,full.jobs),selectionDigest(focused.local,focused.jobs));
  for(const file of ['scripts/native-shutdown.test.js','scripts/desktop-server-lifecycle.test.js'])
    assert.deepEqual(select(file).required.mac,['nativeShell','iosBuild']);
  assert.deepEqual(appleChecks({swift:true,nativeShell:false,suites:true}),{mac:['swift','iosBuild'],iphone:[]});
});

test('local iPhone selection keeps both isolated checks and verifies their evidence',async()=>{
  for(const paths of [null,['ios/Melo/App.swift'],['ios/UITests/Test.swift'],['desktop-ui/opening/app.js'],['ios/Tests/a.swift','ios/Melo/Info.plist']])
    assert.equal(needsPhoneUI(paths),true);
  for(const paths of [[],['ios/Tests/a.swift'],['ios/Melo/notes.md'],['desktop-ui/opening/test.md'],['src/server.js']])
    assert.equal(needsPhoneUI(paths),false);
  assert.deepEqual(appleChecks({iphone:true}).iphone,['iosBuild','testSaveKeyThenReopenAndUseConnection','testAQuestionOutlivesARestartAndATappedAnswerGoesOn']);
  const checker=await readFile(new URL('../ios/scripts/check-ui-receipts.py',import.meta.url),'utf8');
  assert.match(checker,/result != 'Passed' or name not in pending/);
  assert.match(checker,/if not receipts or not all\(ok is True/);
  assert.match(checker,/if pending:\n +raise SystemExit/);
  assert.match(checker,/len\(asked\) != len\(receipts\).*By bike \+ my notes/);
  assert.match(checker,/\['probe', 'chat', 'chat'\]/);
  assert.match(checker,/if len\(args\) != 2:/);
  assert.match(checker,/not run\.is_absolute\(\)/);
  assert.match(checker,/run\.resolve\(\)\.name == 'rerun'.*\(run\/'rerun'\)\.exists\(\)/);
});
