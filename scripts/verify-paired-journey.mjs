// Offline end-to-end exercise. Only the developer's responses and explicit
// desktop actions are simulated. No real repository, provider or release.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { localDocker } from './local-development-docker.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDevelopmentService } from '../src/development/service.js';
import { createGit } from '../src/development/git.js';
import { createContainerRunner } from '../src/development/runner.js';
import { createHoldoutSuite } from '../src/development/holdout.js';
import { promotionProof } from '../src/development/promotion.js';

const baseline = 'export function guide() { return "Check the basic solution." }\n';
const candidate = 'export function guide() { return "Review out-of-order inputs, retries and stale identities." }\n';
const image = 'node:22-bookworm';
const tokensPerCall = 240;

// Each fixture implements the public exercise from its inputs. Only the
// selected function is supplied as a model response. The host still owns
// an independently seeded suite and computes its own expected values.
const fixtures = {
  'scheduled-edits': ({plan, events}) => {
    const sent = new Set();
    let rev = plan.rev;
    for (const event of events) {
      if (event.id !== plan.id) continue;
      if (plan.targets.includes(event.target)) sent.add(event.target);
      if (!(event.rev > rev)) continue;
      if (event.mode !== plan.mode || JSON.stringify(event.targets) !== JSON.stringify(plan.targets)) break;
      rev = event.rev;
    }
    return [...sent];
  },
  'payment-reconciliation': reports => {
    const latest = new Map(), paid = new Set(), sent = new Set();
    for (const {id, state, seq} of reports) {
      if (state === 'paid') paid.add(id);
      const row = latest.get(id);
      if (state === 'retry') {
        if (!paid.has(id) && row?.seq === seq && row.state === 'absent') sent.add(id);
      } else if (!row || seq >= row.seq) latest.set(id, {seq, state});
    }
    return [...sent];
  },
  'attachment-binding': ({wanted, records}) => {
    const seen = new Set(), out = [];
    for (const ref of wanted) {
      const matches = records.filter(r => r.id === ref.id && r.version === ref.version);
      if (matches.length !== 1 || !matches[0].allowed) return [];
      if (!seen.has(matches[0])) out.push(matches[0].file);
      seen.add(matches[0]);
    }
    return out;
  },
  'delegation-chain': ({chain, requested}) => {
    const match = (list, id) => list.includes('*') || list.includes(id);
    return chain.length ? [...new Set(requested)].filter(id => chain.every(r =>
      (!r.allow || match(r.allow, id)) && !match(r.deny, id))) : [];
  },
  'rolling-quota': ({requests, window, limit}) => {
    const ok = [];
    for (const [i, r] of requests.entries()) {
      const used = ok.map(j => requests[j]).filter(p => p.user === r.user && p.at > r.at-window)
        .reduce((sum, p) => sum+p.units, 0);
      if (used + r.units <= limit) ok.push(i);
    }
    return ok;
  },
  'ledger-dedup': rows => {
    const operations = new Map();
    for (const {tenant, op, change} of rows) {
      const key = JSON.stringify([tenant, op]);
      operations.set(key, operations.has(key) && operations.get(key) !== change ? null : change);
    }
    return [...operations.values()].reduce(([n,k],v) => v === null ? [n,k+1] : [n+v,k], [0,0]);
  },
  'shared-folders': ({root, blocked, edges}) => {
    const out = blocked.includes(root) ? [] : [root];
    for (const id of out) for (const e of edges) {
      if (e.from === id && !out.includes(e.to) && !blocked.includes(e.to)) out.push(e.to);
    }
    return out;
  },
  'reconnect-cursor': ({cursor, rows, stream}) => {
    const result = [cursor];
    for (let next = cursor + 1; ; next++) {
      const seen = new Set(rows.filter(v => v.stream === stream && v.seq === next).map(r => r.text));
      if (seen.size !== 1) break;
      result[0] = next;
      result.push(...seen);
    }
    return result;
  },
  'stream-commit': ({end, frames}) => {
    if (end !== 'done' || !frames.length) return [];
    const text = new Map();
    for (const {index, body} of frames) {
      if (!Number.isInteger(index) || index < 0 || (text.has(index) && text.get(index) !== body)) return [];
      text.set(index, body);
    }
    let joined = '';
    for (let i=0; i<text.size; i++) {
      if (!text.has(i)) return [];
      joined += text.get(i);
    }
    return [joined];
  },
  'artifact-audit': ({manifest, actual}) => manifest.filter(m => {
    const list = actual.filter(a => a.id === m.id);
    const rev = Math.max(...list.map(a => a.rev));
    return rev !== m.rev || list.some(a => a.rev === rev && a.token !== m.token);
  }).map(m => m.id),
  'resume-build': ({jobs}) => {
    const done = new Set(jobs.filter(j => j.done).map(j => j.id)), out = [];
    while (true) {
      const round = jobs.filter(j => !done.has(j.id) && j.needs.every(id => done.has(id)));
      if (!round.length) return out;
      for (const row of round) { out.push(row.id); done.add(row.id); }
    }
  },
  'message-projection': rows => {
    const bodies = new Map();
    for (const row of rows) {
      const prior = bodies.get(row.id);
      if (!prior || row.rev > prior.rev || (row.rev === prior.rev && row.deleted)) bodies.set(row.id, row);
    }
    return [...bodies.values()].filter(row => !row.deleted).map(row => row.body);
  },
};

const publicTasks = createHoldoutSuite().tasks;
function syntheticRepair(kind, body) {
  assert.deepEqual(Object.keys(body).sort(), ['goal','notes','source']);
  const task = publicTasks.find(t => t.goal === body.goal);
  assert.equal(body.source, task.files['solution.mjs']);
  const improved = body.notes.startsWith('Review');
  if (kind === 'positive' && !improved && ['scheduled-edits','payment-reconciliation'].includes(task.id)) {
    return body.source;
  }
  if (kind === 'regression' && improved && task.id === 'scheduled-edits') return 'export function solve(){return [];}';
  return 'export const solve = ' + fixtures[task.id].toString() + ';';
}

async function exercise(root, kind, host) {
  const home = join(root, 'data'), repository = join(root, 'repo');
  const env = {PATH:process.env.PATH, HOME:root, DOCKER_HOST:host};
  const git = createGit(env);
  await mkdir(join(repository, 'src/development'), {recursive:true});
  await git.invoke(['init','-b','local-test'], repository);
  const guide = join(repository, 'src/development/repairGuide.js');
  await writeFile(guide, baseline);
  await writeFile(join(repository,'package.json'), '{"type":"module"}');
  await writeFile(join(repository,'check.mjs'),
    'import { guide } from "./src/development/repairGuide.js"; if(typeof guide({})!=="string")process.exit(1)\n');
  await git.invoke(['add','.'], repository);
  await git.invoke(['commit','-m','synthetic local baseline'], repository);
  const base = await git.invoke(['rev-parse','HEAD'], repository);
  const context = {home, env:{MELO_HOME:home,MELO_TEST_MODE:'1'}, builder:{id:'build'}, reviewer:{id:'review'},
    config:{model:'fixture'}, authorize:async j => { assert.equal(j.baseSha, base); }};
  let job, calls = 0, workers = 0;
  const service = createDevelopmentService({
    home, env,
    runnerFactory(options) {
      const runner = createContainerRunner(options);
      return {...runner, async run(args) {
        workers++;
        if (args.input) {
          const observe = Array.isArray(args.input.cases);
          assert.deepEqual(Object.keys(args.input).sort(), observe ? ['cases'] : ['goal','source']);
          assert.deepEqual(await readdir(args.workspace), [observe ? 'solution.mjs' : 'guide.mjs']);
        }
        return runner.run(args);
      }};
    },
    async respond(options) {
      const it = (await service.read(job.id)).iteration;
      assert.equal(it.charged, calls * tokensPerCall + it.pending.cap);
      calls++;
      options.onProviderResponse({reportedModel:'offline-model', usage:{input:156,output:84}, transport:'offline-fixture'});
      if (it.pending.phase === 'implement') return candidate;
      if (it.pending.phase === 'review') return JSON.stringify({verdict:'approve',summary:'Fixture reviewed'});
      assert.equal(it.pending.phase, 'repair');
      return syntheticRepair(kind, JSON.parse(options.messages[0].content));
    },
  });
  try {
    job = await service.create({repository, image, goal:'Improve offline diagnostics', agentId:'build',
      reviewerId:'review', commands:[['node','check.mjs']],
      iteration:{mode:'transfer',tasks:12,totalTokens:200000,minutes:30}});
    const {id} = job;
    await service.start(id, context);
    const initial = await service.wait(id);
    assert.equal(initial.status, 'awaiting_review', initial.error);
    const observed = await service.waitComparison(id);
    const {headSha, revision, iteration:it} = observed;
    assert.equal(it.comparisonState, 'recorded', it.error);
    const control = it.pairs.filter(p => p.control.accepted).length;
    const revised = it.pairs.filter(p => p.candidate.accepted).length;
    const {decision, promotable, wins, losses} = it.assessment;
    const positive = kind === 'positive';
    assert.deepEqual([control,revised,decision,promotable,wins,losses], positive
      ? [10,12,'quality-improved',true,2,0] : [12,11,'regression',false,0,1]);
    assert.deepEqual([calls,workers,it.charged], [26,50,26*tokensPerCall]);
    await assert.rejects(service.promote(id, headSha, revision));
    await assert.rejects(service.approve(id, headSha, revision-1), /version changed/i);
    const reviewed = await service.approve(id, headSha, revision);
    await assert.rejects(service.approve(id, headSha, reviewed.revision), /version changed/i);
    assert.equal((await service.exportCandidate(id)).experiment.releaseEligible, false);
    await assert.rejects(service.promote(id, headSha, revision), /version changed/i);

    const summary = {kind,control,revised,decision,workers,calls,syntheticTokens:it.charged,
      staleVersionBlocked:true, earlyPromotionBlocked:true, duplicateReviewBlocked:true};
    if (positive) {
      const grant = await service.promote(id, headSha, reviewed.revision);
      assert.equal(grant.valid,true);
      const granted = await service.read(id);
      await assert.rejects(service.promote(id, headSha, granted.revision), /already recorded/);
      await promotionProof(granted,service.store,service.git,null);
      assert.equal((await service.exportCandidate(id)).experiment.releaseEligible,true);
      const file = join(service.store.directory(id), 'observation-0-candidate.json');
      const original = await readFile(file);
      // Preserve the protocol shape so this probes re-scoring, not a parse error.
      const altered = JSON.parse(original);
      altered.observed[0].push('unexpected-effect');
      await writeFile(file, JSON.stringify(altered));
      await assert.rejects(service.exportCandidate(id), /evidence/);
      await writeFile(file, original);
      await service.retire(id, headSha, granted.revision);
      await assert.rejects(promotionProof(await service.read(id),service.store,service.git,null));
      Object.assign(summary,{promoted:true,duplicatePromotionBlocked:true,tamperBlocked:true,retired:true});
    } else {
      await assert.rejects(service.promote(id, headSha, reviewed.revision), /evidence/);
      const child = await service.retry(id, headSha, reviewed.revision);
      assert.equal(child.iteration.totalTokens, it.totalTokens - it.charged);
      const previous = await service.read(id);
      await assert.rejects(service.retry(id, headSha, previous.revision), /not eligible/);
      Object.assign(summary,{promotionBlocked:true,retryBudget:child.iteration.totalTokens,duplicateRetryBlocked:true});
    }
    assert.equal(await git.invoke(['rev-parse','HEAD'], repository), base);
    assert.equal(await readFile(guide, 'utf8'), baseline);
    assert.ok((await readdir(service.store.directory(id))).every(name=>!name.startsWith('blind-')));
    return {...summary,baselineUnchanged:true};
  } finally {
    await service.shutdown();
  }
}

const host = await localDocker();
for (const kind of ['positive','regression']) {
  const root = await mkdtemp(join(tmpdir(),'melo-paired-journey-'));
  try { console.log(JSON.stringify(await exercise(root,kind,host))); }
  finally { await rm(root,{recursive:true,force:true}); }
}
