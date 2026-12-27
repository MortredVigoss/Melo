// Local Apple checks extend the existing integration plan. No network or remote lookup.
import {createHash} from 'node:crypto';

export const NATIVE_SHELL_TESTS=['scripts/native-shutdown.test.js','scripts/desktop-server-lifecycle.test.js'];
const FILE_TOOLS='src/tools/builtins/phase2a.fileTools.test.js';

export function localApplePlan(plan,files,excluded={}) {
  const nativeShell=plan.files.some(path=>NATIVE_SHELL_TESTS.includes(path));
  const safety=Boolean(plan.fullUnit||plan.files.some(p=>p.startsWith('src/safety/')||p===FILE_TOOLS));
  const selected=new Set(plan.files);
  if(safety) {
    const pattern=/^src\/safety\/[^/]+\.test\.js$/;
    const group=files.filter(file=>pattern.test(file));
    if(!group.length||Object.keys(excluded).some(file=>pattern.test(file))||!files.includes(FILE_TOOLS))
      throw Error('Incomplete local file safety group');
    for(const file of [...group,FILE_TOOLS])selected.add(file);
  }
  const jobs={nativeShell,swift:Boolean(plan.swift||nativeShell),suites:Boolean(plan.swift),safety,
    replay:Boolean(plan.fullUnit||plan.swiftSuites?.includes('SharedAgentCoreTests')),
    iphone:needsPhoneUI(plan.changed)};
  return {local:{...plan,files:[...selected].sort()},jobs,required:appleChecks(jobs)};
}

export function needsPhoneUI(paths) {
  return paths===null||paths.some(path=>!path.endsWith('.md')&&!path.startsWith('ios/Tests/')&&
    (path.startsWith('ios/')||path.startsWith('desktop-ui/opening/')));
}

export function selectionDigest(plan, jobs) {
  const {changed,docs,reason,reasons,base,...selection}=plan;
  return createHash('sha256').update(JSON.stringify([selection,jobs])).digest('hex').slice(0,16);
}

export function appleChecks(jobs) {
  return {
    mac:[
      ...(jobs.swift&&jobs.nativeShell!==false?['nativeShell']:[]),
      ...(jobs.swift&&jobs.suites!==false?['swift']:[]),
      ...(jobs.swift?['iosBuild']:[]),
      ...(jobs.safety?['macFileSafety']:[]),
      ...(jobs.swift&&jobs.replay?['taskReplay']:[]),
    ],
    iphone:jobs.iphone?['iosBuild','testSaveKeyThenReopenAndUseConnection','testAQuestionOutlivesARestartAndATappedAnswerGoesOn']:[],
  };
}
