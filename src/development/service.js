import { freezeAssessment, confirmVersion, promotionProof, verifiedAssessment, recordedAssessment, confirmedRelease } from './promotion.js';
import { baselineDiagnoser } from './diagnose.js';
import { integrateCandidate } from './integration.js';
import { guidePath } from './transferPlan.js';
import { changeGuide, reviewGuide, modelIdentity } from './developerModel.js';
import { runTransfer } from './experiment.js';
import { developmentSignals } from './signals.js';
import { policyFor, regressionController } from './contractGate.js';
import { readFile, cp, rm, readdir, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { assessComparisons, beginAttempt, comparison, isolatedFileDriver, iterationPlan, toolchainPath, trialPlan, withIterationBudget } from './iteration.js';
import { releasesFor } from './nativeRelease.js';
import { createSimulatorHost } from './simulator.js';
import { randomUUID } from 'node:crypto';
import { createJobStore, atomicJSON } from './store.js';
import { createGit, repositoryRules } from './git.js';
import { createContainerRunner, commandArguments, digest } from './runner.js';

const activeStages = new Set(['implementing', 'testing', 'reviewing']);
const sensitiveChange = path => /(^|\/)(?:[^/]*\.(?:test|spec)\.[^/]+|tests?|__tests__|scripts|\.github|AGENTS\.md|CLAUDE\.md|package(?:-lock)?\.json|safety|development|permissions?)(\/|$)/i.test(path)
  || /^(?:src\/(?:tools\/|http\/|runtime\/|domain\/agent\/capabilit|server\.js|config\.js)|desktop-app\/|native\/)/.test(path);
const fail = message => { throw new Error(message); };
const plan = value => {
  if (!Array.isArray(value) || !value.length || value.length > 16) fail('Choose at least one required verification command');
  return value.map(commandArguments);
};

export function createDevelopmentService({ home, env, implement, review, publish = async () => {}, respond, runnerFactory = createContainerRunner }) {
  // All paths and environment are captured by the host at construction.
  const store = createJobStore(home), git = createGit(env), active = new Map();
  const regression = regressionController({home,env,store,git,runnerFactory});
  const preparing = new Set(), campaigns = new Map(), nativeSessions = new Map();
  const runnerFor = job => runnerFactory({ env, directory: store.directory(job.id) });
  const simulator = createSimulatorHost({ env, store, git });
  const save = async job => { await store.save(job); await publish(job); return job; };
  const candidateCurrent = async (job, approvedDescendant) => {
    if (job.simulator?.cleanupError) fail('Reconcile the previous simulator session before continuing');
    if (!job.headSha || await git.tree(job) !== job.treeSha) fail('Candidate changed; run verification and review again');
    const source = await git.repository(job.repository);
    const integrated = job.integration?.merged===job.headSha || job.integration?.pending?.operation==='merge';
    if ((source.baseSha !== (job.targetBaseSha || job.baseSha) && !(integrated && source.baseSha===job.headSha) && !(approvedDescendant && source.baseSha===approvedDescendant)) || source.branch !== job.branch) fail('Target branch changed; preserve this candidate and create a job on the new baseline');
  };
  async function evidenceCurrent(job, {sandbox=false,approvedDescendant} = {}) {
    await candidateCurrent(job,approvedDescendant);
    if (job.iteration?.parentId && digest(job.iteration.acceptance) !== job.iteration.acceptanceHash) fail('Held-out acceptance policy changed');
    if (job.policyHash !== policyFor(job)) fail('Verification policy changed');
    await regression.verify(job);
    if (job.tests?.length !== requiredCommands(job).length) fail('Required tests are missing');
    for (const [index, receipt] of job.tests.entries()) {
      if (receipt.status !== 'passed' || receipt.exitCode !== 0 || receipt.headSha !== job.headSha || receipt.treeSha !== job.treeSha || JSON.stringify(receipt.argv) !== JSON.stringify(requiredCommands(job)[index])) fail('Required verification did not pass on this candidate');
      const file = join(store.directory(job.id), 'runs', receipt.id);
      if (digest(await readFile(`${file}.log`).catch(error => { if (error.code === 'ENOENT') return Buffer.alloc(0); throw error; })) !== receipt.logHash) fail('Verification log changed');
      if (digest(await readFile(`${file}.json`)) !== receipt.receiptHash) fail('Verification receipt changed');
    }
    if (job.simulator?.requiredControl && (job.nativeVerification?.treeSha !== job.treeSha || job.nativeVerification?.control !== job.simulator.requiredControl || job.nativeVerification?.headSha !== job.headSha)) fail('Missing fixed simulator observation on this candidate');
    if (job.nativeVerification) await simulator.screenshot(job.id, job.nativeVerification.screenshot);
    if (!job.review || job.review.headSha !== job.headSha || job.review.treeSha !== job.treeSha || job.review.verdict !== 'approve') fail('Read-only review has not approved this candidate');
    if (!sandbox && job.sensitiveFiles?.length && job.manualReview?.headSha !== job.headSha) fail('Changes to tests, policy or execution require desktop review');
  }
  const requiredCommands = job => job.iteration?.parentId ? [...job.commands, ['node', '-e', job.iteration.acceptance]] : job.commands;
  function notify(job, label, status) {
    job.activity = [...(job.activity || []).slice(-79), { at: new Date().toISOString(), label, status }];
    return save(job);
  }
  async function simulate(job, args, signal, authorize) {
    if (!job.simulator) fail('No simulator configured for this job');
    if (args.action === 'prepare') { job.simulator.cleanupPending = true; await save(job); }
    if (args.action !== 'close') await authorize?.();
    const result = await simulator.invoke(job, args, signal, phase => notify(job, 'iPhone · ' + phase, 'running'));
    if (args.action === 'prepare') job.simulator.targetTree = result.treeSha || null;
    if (result.hash) job.simulator.screenshot = { hash: result.hash, treeSha: job.simulator.targetTree, at: new Date().toISOString() };
    if (result.observedControl) job.simulator.assertion = { control: result.observedControl, treeSha: job.simulator.targetTree, at: new Date().toISOString() };
    if (args.action === 'close') { job.simulator.cleanupPending = false; delete job.simulator.cleanupError; }
    await save(job);
    return result;
  }
  const ancestor = async job => {
    if (!job.iteration?.predecessor) return null;
    const parent = await store.read(job.iteration.predecessor);
    if (!parent.promotion?.valid || parent.iteration?.mode !== 'transfer' || parent.iteration?.generation !== 1 ||
        parent.repository !== job.repository || parent.baseSha !== job.baseSha || parent.image !== job.image ||
        parent.agentId !== job.agentId || parent.reviewerId !== job.reviewerId) fail('Invalid or retired experiment parent');
    if (parent.iteration.retryOf) fail('A fresh third bank is required');
    const mergedChild=job.integration?.merged===job.headSha || job.integration?.pending?.operation==='merge';
    await evidenceCurrent(parent,{approvedDescendant:mergedChild ? job.headSha : undefined});
    await promotionProof(parent,store,git,null);
    return parent;
  };
  async function verifyRelease(job) {
    if(job.status!=='awaiting_merge') fail('Engineering acceptance is incomplete');
    await evidenceCurrent(job);
    return promotionProof(job,store,git,await ancestor(job));
  }
  const service = {
    store, git, read: store.read, simulator,
    checkContracts: input => regression.scan(input),
    async retry(id,headSha,revision) {
      return store.lock(id,async()=>{
        const prior=await store.read(id), it=prior.iteration;
        confirmVersion(prior,headSha,revision);
        if (it?.mode!=='transfer' || it.generation!==1 || it.retryId || it.retryOf || it.comparisonState!=='recorded' ||
            !it.assessment || it.assessment.promotable || it.pending || it.invalid || prior.promotion?.retiredAt)
          fail('Experiment is not eligible for a second attempt');
        await evidenceCurrent(prior,{sandbox:true});
        await recordedAssessment(prior,store);
        const remaining=Math.floor((it.expiresAt-Date.now())/60000);
        if (remaining<15) fail('Insufficient remaining experiment budget');
        const next={mode:'transfer',tasks:it.tasks,totalTokens:it.totalTokens-it.charged,minutes:remaining,
          metric:it.metric,objective:it.objective};
        iterationPlan(next);
        // Only aggregate error types reach the next builder. No answer, task ID
        // or test input from the evaluation process is carried over.
        const lessons={wins:it.assessment.wins,losses:it.assessment.losses,
          failedCategories:it.pairs.filter(p=>!p.candidate.accepted).map(p=>p.category),
          normalRegressions:it.pairs.filter(p=>p.candidate.normalPassed===false).length,
          medianSaving:it.assessment.improvement,advice:'Design an alternative. Preserve simple correct repairs; avoid distracting checklists.'};
        const retryId='dev_'+randomUUID();
        it.retryId=retryId;
        await save(prior);
        try {
          return await service.create({repository:prior.repository,goal:prior.goal,agentId:prior.agentId,
            reviewerId:prior.reviewerId,commands:prior.commands,image:prior.image,iteration:next,
            simulator:prior.simulator ? {mode:prior.simulator.mode,requiredControl:prior.simulator.requiredControl,
              ...(prior.simulator.mode==='local'?{app:join(store.directory(id),'native','reference.app')}:{})} : null},
            null,{retryId,prior,lessons});
        } catch(error) {
          const pending=await store.read(retryId).catch(()=>null);
          if (!pending?.initialized) {delete it.retryId; await save(prior);}
          throw error;
        }
      });
    },
    async promote(id,headSha,revision) {
      return store.lock(id,async()=>{
        const job=await store.read(id);
        confirmVersion(job,headSha,revision);
        if (job.promotion?.retiredAt || job.promotion?.valid) fail('Experiment decision already recorded');
        await evidenceCurrent(job);
        const record=await verifiedAssessment(job,store,git,await ancestor(job));
        job.promotion={valid:true,headSha,binding:record.binding,approvedAt:new Date().toISOString(),
          manualReviewHash:digest(JSON.stringify(job.manualReview)),revision};
        await save(job);
        return job.promotion;
      });
    },
    async retire(id,headSha,revision) {
      return store.lock(id,async()=>{
        const job=await store.read(id);
        confirmVersion(job,headSha,revision);
        if (job.iteration?.mode!=='transfer' || !['awaiting_merge','awaiting_review','blocked'].includes(job.status) ||
          job.iteration.comparisonState==='running' || job.promotion?.retiredAt) fail('Experiment is not available');
        job.promotion={...job.promotion,headSha,valid:false,retiredAt:new Date().toISOString()};
        await save(job);
        return job.promotion;
      });
    },
    async integrate(id,headSha,revision,operation) {
      return store.lock(id,async()=>{
        const job=await store.read(id);
        confirmVersion(job,headSha,revision);
        if (job.iteration?.mode!=='transfer') fail('Only a promoted experiment can be integrated here');
        return integrateCandidate({job,operation,verify:()=>verifyRelease(job),save,env,runner:runnerFor(job),directory:store.directory(job.id)});
      });
    },
    async reconcileRelease(job) {
      if (!job.issueId || !job.headSha || job.observedRelease===job.headSha) return job;
      if (!confirmedRelease(job,await releasesFor(home,job.id))) return job;
      return store.lock(job.id,async()=>{
        const current=await store.read(job.id);
        if (current.headSha!==job.headSha || current.observedRelease===current.headSha) return current;
        await developmentSignals(home).released(current.issueId,current.id,current.headSha);
        current.observedRelease=current.headSha;
        return save(current);
      });
    },
    async progress(id) {
      const job = await store.read(id);
      const releases = (await releasesFor(home,id)).map(({ target, phase, updatedAt }) => ({ target,phase,updatedAt }));
      return { id, releases, goal: job.goal, status: job.status, baseSha: job.baseSha, headSha: job.headSha, updatedAt: job.updatedAt,
        current: job.activity?.at(-1), activeCommand: job.activeRun?.argv?.[0], verified: job.tests?.filter(t => t.status === 'passed').length || 0,
        expected: requiredCommands(job)?.length, failure: job.error, generation: job.iteration?.generation, attempts: job.iteration?.attempts?.length,
        tokens: job.iteration?.charged, trials: job.iteration?.trials, screen: job.simulator?.screenshot, assertion: job.simulator?.assertion };
    },
    async deviceAction(id, args) {
      return store.lock(id, async () => {
        const job = await store.read(id);
        if (activeStages.has(job.status)) fail('The running Agent owns this simulator');
        clearTimeout(nativeSessions.get(id));
        const label = 'iPhone · ' + args.action;
        await notify(job, label, 'running');
        try {
          const result = await simulate(job, args);
          await notify(job, label, 'done');
          return result;
        } catch (error) { await notify(job, label, 'failed'); throw error; }
        finally {
          if (job.simulator?.cleanupPending) {
            const expiry = setTimeout(() => service.deviceAction(id, { action: 'close' }).catch(() => nativeSessions.delete(id)), 10 * 60000);
            expiry.unref(); nativeSessions.set(id, expiry);
          } else nativeSessions.delete(id);
        }
      });
    },
    async list() {
      await regression.recover();
      const rows = await store.list();
      for (const [index, job] of rows.entries()) if (((job.status === 'preparing' && !preparing.has(job.id)) || activeStages.has(job.status) || job.iteration?.comparisonState === 'running' || (job.simulator?.cleanupPending && !job.simulator.cleanupError && !nativeSessions.has(job.id))) && !active.has(job.id) && !campaigns.has(job.id)) {
        try { rows[index] = await this.recover(job.id); }
        catch (error) { rows[index] = { ...job, recoveryError: error.message }; }
      }
      for (const [index,row] of rows.entries()) if (row.issueId && row.headSha && !active.has(row.id)) {
        try { rows[index]=await this.reconcileRelease(row); }
        catch(error) { rows[index]={...row,observationError:error.message}; }
      }
      return rows;
    },
    async create({ repository, goal, agentId, reviewerId, commands, image = 'melo-development:local', iteration, issueId, simulator: native }, lineage = null, retry = null) {
      if (typeof goal !== 'string' || !goal.trim() || goal.length > 12000) fail('A bounded development goal is required');
      if (!agentId || !reviewerId || agentId === reviewerId) fail('Choose a separate implementation and review Agent');
      const tests = plan(commands), source = await git.repository(repository);
      const id = retry?.retryId || lineage?.id || `dev_${randomUUID()}`, directory = store.directory(id);
      const job = { version: 1, id, goal: goal.trim(), repository: source.root, baseSha: source.baseSha, branch: source.branch, agentId, reviewerId,
        workspace: join(directory, 'candidate'), gitDir: join(directory, 'git'), commands: tests, status: 'preparing', initialized: false, revision: 0, tests: [], createdAt: new Date().toISOString() };
      let issue;
      if (issueId) {
        issue = await developmentSignals(home).proposal(issueId);
        const status=(await developmentSignals(home).snapshot()).issues.find(row=>row.id===issueId)?.status;
        if (!['open','reopened'].includes(status) || !issue || issue.id !== issueId) fail('Unknown local issue');
        job.issueId = issueId;
      }
      job.iteration = lineage?.iteration || iterationPlan(iteration);
      if (((issue?.contract || issue?.probe) && job.iteration) || (issue?.contract && issue.version!==source.baseSha)) {
        fail('Contract repair requires an ordinary job on the exact failed revision');
      }
      if (retry) {
        if (source.baseSha!==retry.prior.baseSha || source.branch!==retry.prior.branch) fail('Retry baseline changed');
        Object.assign(job.iteration,{retryOf:retry.prior.id,connection:retry.prior.iteration.connection,
          lessons:retry.lessons,expiresAt:retry.prior.iteration.expiresAt,models:retry.prior.iteration.models});
      }
      if (lineage) {
        if (source.baseSha !== lineage.parent.baseSha || source.branch !== lineage.parent.branch) fail('Target branch changed during comparison');
        job.targetBaseSha = lineage.parent.baseSha;
        job.baseSha = lineage.parent.headSha;
      }
      await mkdir(directory, { recursive: true, mode: 0o700 });
      preparing.add(id);
      try { return await store.lock(id, async () => {
      await save(job);
      // Resolve an existing image to its immutable ID. Never silently pull or
      // execute host commands when Docker or the configured image is absent.
      try {
        job.image = await runnerFor(job).image(image);
        await git.checkout(job, lineage?.parent.gitDir);
        if (issue?.contract || (issue?.probe && !job.iteration)) await regression.prepare(job,issue);
        job.policyHash = policyFor(job);
        if (job.iteration?.mode === 'transfer') {
          await git.privateGit(job,['cat-file','-e',job.baseSha+':'+guidePath]);
          const prior=await ancestor(job);
          if (prior) job.iteration.lessons=prior.iteration.pairs.map(p=>({category:p.category,won:!p.control.accepted && p.candidate.accepted,unresolved:!p.candidate.accepted}));
        } else if (job.iteration) {
          try { await git.privateGit(job, ['cat-file', '-e', (job.iteration.driverSha || job.baseSha) + ':' + toolchainPath]); }
          catch { fail('Two-generation comparison needs a committed developer tool module at ' + toolchainPath + ' on the selected baseline'); }
        }
        job.simulator = await simulator.bind(id, native);
        if (native?.requiredControl) {
          if (job.simulator?.mode !== 'worker' || typeof native.requiredControl !== 'string' || native.requiredControl.length > 256 || native.requiredControl.startsWith('-')) fail('A fixed control assertion requires a candidate simulator build');
          job.simulator.requiredControl = native.requiredControl;
        }
        // Review finding 2 (2026-10-26): the image froze `npm ci` at build
        // time. Verification against dependencies that do not match the
        // baseline lockfile would be misleading, so a labelled image must
        // match and an unlabelled one is recorded as unverifiable.
        const lock = await readFile(join(job.workspace, 'package-lock.json')).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
        if (lock) {
          job.lockHash = digest(lock);
          const labels = typeof runnerFor(job).labels === 'function' ? await runnerFor(job).labels(job.image) : {};
          const expected = labels['melo.lock-sha256'];
          if (expected && expected !== job.lockHash) fail('The container image was built from a different package-lock.json than this baseline. Run npm run build:development-image, then create the job again.');
          if ((job.iteration || job.regression) && !expected) fail('Two-generation comparisons require a dependency-stamped image. Run npm run build:development-image.');
          if (!expected) job.imageWarning = 'The image carries no dependency lock label; verification cannot confirm its dependencies match the baseline.';
        }
        job.rules = await repositoryRules(job.workspace);
        if (job.issueId) await developmentSignals(home).bind(job.issueId, job.id);
        job.initialized = true; job.status = 'created';
        return save(job);
      } catch (error) { job.status = 'blocked'; job.error = error.message; await save(job); throw error; }
      }); } finally { preparing.delete(id); }
    },
    async start(id, context, parentId = null) {
      if (active.has(id)) fail('Development job is already active');
      const job = await store.read(id);
      if (job.iteration?.parentId && job.iteration.parentId !== parentId) fail('Resume this trial from the original comparison');
      if (job.simulator?.cleanupError) fail('Recover the previous simulator session before restarting');
      if (!job.initialized) fail('Job preparation did not complete. Fix the runner or image and create a new job.');
      if (job.policyHash!==policyFor(job)) fail('Verification policy changed');
      if (activeStages.has(job.status)) fail('Recover the interrupted controller before resuming');
      // Validate identity/capabilities before marking running or invoking any
      // model. The HTTP adapter builds context from local Agent profiles.
      await context.authorize(job);
      const source = await git.repository(job.repository);
      if (source.baseSha !== (job.targetBaseSha || job.baseSha) || source.branch !== job.branch) fail('Target branch changed; create a job on the new baseline');
      if (job.iteration?.trials && Object.keys(job.iteration.trials).length) fail('This initial candidate is fixed for its paired comparison');
      if (job.iteration && ['awaiting_review', 'awaiting_merge'].includes(job.status)) fail('This iteration is complete; review its fixed candidate');
      const transfer=job.iteration?.mode === 'transfer';
      if (job.promotion?.retiredAt) fail('Experiment has been retired');
      if (transfer && job.iteration.expiresAt && Date.now()>=job.iteration.expiresAt) fail('Experiment expired');
      if (transfer && (job.iteration.pending || job.iteration.inFlight)) fail('Unsettled model usage. Automatic replay is disabled.');
      if (transfer && job.iteration.connection && job.iteration.connection !== modelIdentity(context)) fail('Model settings changed');
      if (transfer) job.iteration.expiresAt ||= Date.now()+job.iteration.totalMs;
      const controller = new AbortController();
      const item = { controller, promise: null };
      let announce, rejectStart;
      const started = new Promise((resolve, reject) => { announce = resolve; rejectStart = reject; });
      if (active.has(id)) fail('Development job is already active');
      active.set(id, item);
      item.promise = store.lock(id, async () => {
        const latest = await store.read(id);
        if (latest.revision!==job.revision) fail('Development version changed. Refresh and inspect this revision.');
        let deadlineTimer;
        const performAttempt = async () => {
          clearTimeout(nativeSessions.get(id)); nativeSessions.delete(id);
          if (job.iteration) {
            beginAttempt(job.iteration);
            if (transfer) job.iteration.deadlineAt=Math.min(job.iteration.deadlineAt,job.iteration.expiresAt);
            clearTimeout(deadlineTimer);
            deadlineTimer = setTimeout(() => controller.abort(new Error('Iteration deadline exceeded')), Math.max(1, job.iteration.deadlineAt - Date.now()));
            deadlineTimer.unref();
          }
          job.nativeVerification = null; job.tests = []; job.review = null; job.manualReview = null; job.error = null; job.activeRun = null;
          job.status = 'implementing'; await save(job);
          announce({ id, status: 'implementing' });
          const runner = runnerFor(job);
          const authorize = async () => {
            await context.authorize(job);
            controller.signal.throwIfAborted();
          };
          const device = args => simulate(job,args,controller.signal,authorize);
          const checkRegression = async phase => {
            if (!job.regression) return;
            await notify(job, 'contract · '+phase,'running');
            await regression.run(job,phase,{save,signal:controller.signal,authorize});
            await notify(job, 'contract · '+phase,'done');
          };
          await checkRegression('before');
          const execute = async (argv, { workspace = job.workspace, gitDir = job.gitDir, writable = true, collectChanges = writable, input, timeoutMs = 3600000 } = {}) => {
            await authorize();
            const receipt = await runner.run({ image: job.image, workspace, gitDir, argv, writable, collectChanges, input, timeoutMs, signal: controller.signal,
              onStart: async run => { job.activeRun = run; await save(job); await authorize(); } });
            job.activeRun = null; await save(job);
            return receipt;
          };
          if (job.iteration?.role === 'initial' && !job.iteration.baseline) {
            if (await git.tree(job) !== await git.privateGit(job, ['rev-parse', job.baseSha + '^{tree}'])) fail('A clean baseline is required before implementation');
            const receipts = [];
            for (const argv of job.commands) {
              await notify(job, 'baseline · ' + argv[0], 'running');
              const result = await execute(argv, { collectChanges: false });
              if (controller.signal.aborted || !['passed', 'failed'].includes(result.status) || !Number.isInteger(result.exitCode)) fail('Baseline runner did not finish');
              receipts.push({ id: result.id, baseSha: job.baseSha, exitCode: result.exitCode, status: result.status, logHash: result.logHash });
            }
            job.iteration.baseline = receipts; await save(job);
          }
          const activity = (label, status) => notify(job, label, status);
          const diagnose = !job.iteration ? await baselineDiagnoser({job,git,execute,signal:controller.signal,authorize:context.authorize,save}) : null;
          const fileOperation = job.iteration?.driverSha ? await isolatedFileDriver(job, git, execute) : undefined;
          const parent=transfer ? await ancestor(job) : null;
          await authorize();
          const options = {job,context,signal:controller.signal,save,activity,respond};
          const outcome = transfer ? await changeGuide({...options,parentGuide:parent &&
            await git.privateGit(parent,['show',parent.headSha+':'+guidePath],{raw:true})}) : await withIterationBudget(job, save, 'implement', budget => { controller.signal.throwIfAborted(); return implement({ job, context, budget, signal: controller.signal, execute, fileOperation, activity, diagnose,
            simulate: job.simulator ? device : undefined,
            imageForModel: job.simulator ? async hash => {
              const { defaultEncodeModelImage } = await import('../tools/builtins/webScreenshotTool.js');
              const bytes = await readFile(join(store.directory(job.id), 'native', hash + '.jpg'));
              if (digest(bytes) !== hash) fail('Simulator evidence changed');
              const jpeg = await defaultEncodeModelImage(bytes);
              return jpeg ? 'data:image/jpeg;base64,' + jpeg.toString('base64') : null;
            } : undefined }); });
          job.implementation = outcome;
          if (!outcome?.ok) fail(outcome?.output || 'Implementation did not complete');
          if (controller.signal.aborted) fail('Cancelled');
          if (job.regression) {
            await authorize();
            await regression.attachTest(job);
          }
          Object.assign(job, await git.snapshot(job));
          job.changedFiles = await git.changed(job);
          if (transfer && job.changedFiles.some(p=>p!==guidePath)) fail('Unexpected file outside developer tool scope');
          if (!job.changedFiles.length) fail('No candidate changes were produced');
          // A dependency change cannot be verified inside an image whose
          // node_modules were frozen from the old lockfile (review finding 2).
          if (job.changedFiles.some(path => /^package(?:-lock)?\.json$/.test(path))) fail('The candidate changes package.json or package-lock.json; the image dependencies are now stale. Rebuild the image from this candidate in a trusted environment and create a new job to verify it.');
          job.sensitiveFiles = job.changedFiles.filter(path => sensitiveChange(path) || job.commands.some(argv => argv.includes(path) || argv.includes(`./${path}`)));
          if (job.regression) {
            if (job.changedFiles.some(path=>/^(?:scripts\/|src\/development\/|\.github\/|native\/)/.test(path)))
              fail('Contract repairs cannot change their verifier or execution environment');
            job.sensitiveFiles = [...job.changedFiles];
          }
          job.status = 'testing'; await save(job);
          await checkRegression('after');
          const validation = join(store.directory(id), 'validation');
          await rm(validation, { recursive: true, force: true });
          await cp(job.workspace, validation, { recursive: true, dereference: false });
          // Validation may write generated outputs in its own copy, never the
          // candidate. Its Git database stays outside the worker mount too.
          const validationJob = { ...job, workspace: validation, gitDir: join(store.directory(id), 'validation-git') };
          await rm(validationJob.gitDir, { recursive: true, force: true });
          await git.invoke(['init', '--bare', validationJob.gitDir], validation);
          await git.privateGit(validationJob, ['-c', 'protocol.file.allow=always', 'fetch', '--no-tags', '--', job.gitDir, job.headSha]);
          await git.privateGit(validationJob, ['read-tree', job.headSha]);
          await git.privateGit(validationJob, ['update-ref', 'refs/heads/candidate', job.headSha]);
          await git.privateGit(validationJob, ['symbolic-ref', 'HEAD', 'refs/heads/candidate']);
          for (const argv of requiredCommands(job)) {
            const result = await execute(argv, { workspace: validation, gitDir: validationJob.gitDir });
            const receiptPath = join(store.directory(id), 'runs', `${result.id}.json`);
            job.tests.push({ ...result, headSha: job.headSha, treeSha: job.treeSha, receiptHash: digest(await readFile(receiptPath)) });
            job.activeRun = null; await save(job);
            if (result.status !== 'passed') fail('Required verification failed; inspect the command log');
            if (await git.tree(validationJob) !== job.treeSha) fail('Verification modified the source tree; its result is not accepted');
          }
          await candidateCurrent(job);
          if (job.simulator?.requiredControl) {
            // A developer may have navigated or seeded the simulator earlier.
            // The acceptance observation starts from a fresh device and app container.
            if (job.simulator.cleanupPending) await simulate(job, { action: 'close' }, controller.signal);
            await notify(job, 'candidate_simulator · prepare', 'running');
            const built = await device({ action: 'prepare' });
            if (built.treeSha !== job.treeSha) fail('Candidate changed before native observation');
            const { observedControl } = await device({ action: 'assert', selector: job.simulator.requiredControl });
            const { hash } = await device({ action: 'screenshot' });
            job.nativeVerification = { headSha: job.headSha, treeSha: built.treeSha, archiveHash: built.archiveHash, control: observedControl, screenshot: hash };
            await notify(job, 'candidate_simulator · assert', 'done');
          }
          job.status = 'reviewing'; await save(job);
          const diff = await git.diff(job);
          await authorize();
          const result = transfer ? await reviewGuide({...options,diff}) : await withIterationBudget(job, save, 'review', budget => review({ job, context, budget, signal: controller.signal, diff, activity }));
          job.review = { ...result, headSha: job.headSha, treeSha: job.treeSha, reviewedAt: new Date().toISOString() };
          if (result?.verdict !== 'approve') fail('Read-only review requested changes');
          await authorize();
          job.status = job.sensitiveFiles.length ? 'awaiting_review' : 'awaiting_merge';
          if (job.status === 'awaiting_merge') await evidenceCurrent(job);
        };
        try {
          while (true) {
            if (controller.signal.aborted) throw controller.signal.reason;
            try { await performAttempt(); break; }
            catch (error) {
              const it = job.iteration, row = it?.attempts.at(-1);
              if (!row || row.finishedAt) throw error;
              const failedRun = job.tests?.find(r => r.status !== 'passed');
              const diagnostic = failedRun && await readFile(join(store.directory(id), 'runs', failedRun.id + '.log'), 'utf8').catch(() => '');
              Object.assign(row, { finishedAt: new Date().toISOString(), status: 'failed', error: [error.message, job.review?.summary, it.parentId ? '' : diagnostic?.slice(-1200)].filter(Boolean).join(' · '), headSha: job.headSha });
              await save(job);
              if (controller.signal.aborted || row.number >= it.maxAttempts || row.error === it.attempts.at(-2)?.error ||
                  !['Required verification failed; inspect the command log', 'Read-only review requested changes', 'No candidate changes were produced'].includes(error.message)) throw error;
            }
          }
          const row = job.iteration?.attempts.at(-1);
          if (row) Object.assign(row, { finishedAt: new Date().toISOString(), status: job.status, headSha: job.headSha });
        } catch (error) { rejectStart(error); job.status = controller.signal.aborted && controller.signal.reason?.message !== 'Iteration deadline exceeded' ? 'cancelled' : 'blocked'; job.error = controller.signal.reason?.message || error.message; }
        finally {
          clearTimeout(deadlineTimer);
          if (job.simulator?.cleanupPending) {
            try { await simulate(job, { action: 'close' }); }
            catch (error) { job.status = 'blocked'; job.simulator.cleanupError = error.message; job.error = 'Simulator cleanup pending: ' + error.message; }
          }
          job.activeRun = null; await save(job);
        }
        return job;
      }).catch(error => { rejectStart(error); throw error; }).finally(() => active.delete(id));
      item.promise.then(result => {
        if (result.iteration?.role === 'initial' && (result.status === 'awaiting_merge' ||
            (result.iteration.mode === 'transfer' && result.status === 'awaiting_review'))) service.scheduleComparison(id, context);
      }).catch(() => {});
      return started;
    },
    async wait(id) { return active.get(id)?.promise || store.read(id); },
    scheduleComparison(id, context) {
      if (campaigns.has(id)) return;
      const campaign = { stopped: false, child: null, abort:new AbortController() };
      campaigns.set(id, campaign);
      campaign.promise = store.lock(id, async () => {
        const parent = await store.read(id), it = parent.iteration;
        if (it?.mode==='transfer') {
          if (!['awaiting_merge','awaiting_review'].includes(parent.status) || parent.promotion?.retiredAt || it.comparisonState==='recorded') return;
          const timer=setTimeout(()=>campaign.abort.abort(),Math.max(1,it.expiresAt-Date.now()));
          try {
            await evidenceCurrent(parent,{sandbox:true});
            delete it.error;
            const predecessor=await ancestor(parent);
            await runTransfer({job:parent,context,save,git,signal:campaign.abort.signal,store,runnerFactory,env,predecessor,respond});
            await evidenceCurrent(parent,{sandbox:true});
            await ancestor(parent);
            await freezeAssessment(parent,store);
          } catch (error) {
            it.comparisonState=campaign.stopped?'stopped':'blocked';
            delete it.assessment;
            it.error=error.message;
          } finally {clearTimeout(timer); await save(parent);}
          return;
        }
        if (it?.role !== 'initial' || parent.status !== 'awaiting_merge') fail('Approve the initial candidate before comparing');
        try {
          await evidenceCurrent(parent);
          const before = await git.privateGit(parent, ['rev-parse', parent.baseSha + ':' + toolchainPath]);
          const after = await git.privateGit(parent, ['rev-parse', parent.headSha + ':' + toolchainPath]);
          it.toolVersions = { control: before, candidate: after };
          if (before === after) {
            it.comparisonState = 'unchanged-toolchain';
            it.assessment = { decision: 'no-demonstrated-improvement', metric: it.metric };
            return;
          }
          const signature = digest(JSON.stringify([context.builder, context.reviewer, context.config]));
          if (it.configuration && it.configuration !== signature) fail('Model settings changed; the comparison needs its original configuration');
          it.configuration = signature;
          const native = parent.simulator ? { mode: parent.simulator.mode, requiredControl: parent.simulator.requiredControl,
            ...(parent.simulator.mode === 'local' ? { app: join(store.directory(id), 'native', 'reference.app') } : {}) } : null;
          it.comparisonState = 'running'; it.error = null;
          it.trials ||= Array.from({ length: it.repetitions }, () => ({ control: 'dev_' + randomUUID(), candidate: 'dev_' + randomUUID() }));
          await save(parent);
          for (const [index, pair] of it.trials.entries()) {
            // Alternate which developer goes first to reduce cold-start ordering bias.
            for (const role of index % 2 ? ['candidate', 'control'] : ['control', 'candidate']) {
              if (campaign.stopped) break;
              const childId = pair[role];
              let child = await store.read(childId).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
              if (!child) child = await service.create({ repository: parent.repository, goal: it.nextGoal,
                agentId: parent.agentId, reviewerId: parent.reviewerId, commands: parent.commands, image: parent.image, simulator: native },
                { id: childId, parent, iteration: trialPlan(parent, role, role === 'control' ? parent.baseSha : parent.headSha) });
              if (!child.initialized) fail('Trial preparation failed: ' + (child.error || childId));
              if (campaign.stopped) break;
              if ((!child.iteration.attempts.length && child.status === 'created') || (child.status === 'interrupted' && !child.iteration.attempts.at(-1)?.resumedAt)) {
                campaign.child = childId;
                await service.start(childId, context, parent.id);
                if (campaign.stopped) await service.stop(childId);
                await service.wait(childId); campaign.child = null;
              }
            }
          }
          if (campaign.stopped) it.comparisonState = 'stopped';
          else {
            it.pairs = [];
            for (const pair of it.trials) {
              const control = await store.read(pair.control), candidate = await store.read(pair.candidate);
              for (const child of [control, candidate]) if (child.status === 'awaiting_merge') await evidenceCurrent(child);
              it.pairs.push(comparison(control, candidate));
            }
            it.result = it.pairs.at(-1);
            it.assessment = assessComparisons(it.pairs, it.metric);
            const states = it.pairs.flatMap(p => [p.control.status, p.candidate.status]);
            it.comparisonState = states.includes('interrupted') ? 'interrupted' : states.includes('awaiting_review') ? 'awaiting_review' : 'recorded';
          }
        } catch (error) { it.comparisonState = 'blocked'; it.error = error.message; }
        finally { await save(parent); }
      }).finally(() => campaigns.delete(id));
      campaign.promise.catch(() => {});
    },
    async waitComparison(id) { await campaigns.get(id)?.promise; return store.read(id); },
    async compare(id, context) {
      const parent = await store.read(id);
      if (parent.iteration?.role !== 'initial' || (parent.status !== 'awaiting_merge' &&
          !(parent.status==='awaiting_review' && parent.iteration.mode==='transfer'))) fail('A reviewed initial candidate is required');
      await context.authorize(parent);
      this.scheduleComparison(id, context);
      return { id, scheduled: true };
    },
    async shutdown() {
      await regression.shutdown();
      await Promise.allSettled([...new Set([...campaigns.keys(), ...active.keys()])].map(id => this.stop(id)));
      await Promise.allSettled([...nativeSessions.keys()].map(id => this.deviceAction(id, { action: 'close' })));
      for (const timer of nativeSessions.values()) clearTimeout(timer);
      nativeSessions.clear();
    },
    async stop(id) {
      const campaign = campaigns.get(id);
      if (campaign) {
        campaign.stopped = true;
        campaign.abort.abort(new Error('Stopped by user'));
        if (campaign.child && active.has(campaign.child)) active.get(campaign.child).controller.abort(new Error('Stopped by user'));
        await campaign.promise;
        return store.read(id);
      }
      const item = active.get(id);
      if (!item) return this.recover(id);
      item.controller.abort(new Error('Stopped by user'));
      return item.promise;
    },
    async recover(id) {
      if (active.has(id) || campaigns.has(id)) fail('Stop the active job first');
      await store.recoverLock(id);
      return store.lock(id, async () => {
        const job = await store.read(id);
        if (job.iteration?.mode==='transfer') {
          if (job.activeRun?.name) await runnerFor(job).stop(job.activeRun.name);
          job.activeRun=null;
          for(const entry of await readdir(store.directory(id),{withFileTypes:true})) {
            if (!entry.isDirectory() || !/^blind-[a-z0-9]{6}$/i.test(entry.name)) continue;
            const folder=join(store.directory(id),entry.name), runs=join(folder,'runs');
            for(const file of await readdir(runs).catch(e=>{if(e.code==='ENOENT')return []; throw e;})){
              if (!/^[a-f0-9-]{36}\.json$/.test(file)) continue;
              const receipt=JSON.parse(await readFile(join(runs,file),'utf8'));
              if (receipt.name!=='melo-dev-'+file.slice(0,-5)) fail('Unrecognized isolated trial');
              await runnerFor(job).stop(receipt.name);
            }
            await rm(folder,{recursive:true,force:true});
          }
          await save(job);
        }
        if (job.iteration?.comparisonState === 'running' && !campaigns.has(id)) {
          job.iteration.comparisonState = 'interrupted'; await save(job);
        }
        if (job.simulator?.cleanupPending) {
          try { await simulate(job, { action: 'close' }); }
          catch (error) { job.simulator.cleanupError = error.message; }
        }
        const runs = await readdir(join(store.directory(id), 'runs')).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
        for (const file of runs.filter(file => file.endsWith('.json'))) {
          const receipt = JSON.parse(await readFile(join(store.directory(id), 'runs', file), 'utf8'));
          if (['starting', 'running', 'cleanup_failed'].includes(receipt.status)) {
            await runnerFor(job).stop(receipt.name);
            receipt.status = 'interrupted'; receipt.finishedAt = new Date().toISOString();
            await atomicJSON(join(store.directory(id), 'runs', file), receipt);
          }
        }
        if (job.status === 'preparing') {
          job.status = 'interrupted'; job.error = 'Preparation interrupted before initialization. Create a new job.'; await save(job);
        } else if (activeStages.has(job.status)) {
          const row = job.iteration?.attempts.at(-1);
          if (row && !row.finishedAt) Object.assign(row, { finishedAt: new Date().toISOString(), status: 'interrupted', error: 'Controller interrupted; outstanding model allowance retained' });
          job.status = 'interrupted'; job.activeRun = null; job.error = 'Controller interrupted; candidate retained. Resume explicitly to revalidate.'; await save(job); }
        if (job.simulator?.cleanupError) {
          job.status = 'blocked'; job.error = 'Simulator cleanup pending: ' + job.simulator.cleanupError; await save(job);
        }
        return job;
      });
    },
    async approve(id, headSha, revision) {
      const approved = await store.lock(id, async () => {
        const job = await store.read(id);
        if (job.status !== 'awaiting_review' || headSha !== job.headSha ||
            !Number.isSafeInteger(revision) || revision !== job.revision) fail('Review version changed');
        if (job.iteration?.mode === 'transfer' && job.iteration.comparisonState !== 'recorded')
          fail('Complete the independent comparison before approval');
        if (job.iteration?.mode === 'transfer') await recordedAssessment(job,store);
        await evidenceCurrent({ ...job, manualReview: { headSha } });
        job.manualReview = { headSha, revision, reviewedAt: new Date().toISOString() }; job.status = 'awaiting_merge';
        return save(job);
      });
      if (approved.iteration && approved.iteration.mode!=='transfer' && this.prepare) {
        const parent = approved.iteration.parentId ? await store.read(approved.iteration.parentId) : approved;
        await this.compare(parent.id, await this.prepare(parent));
      }
      return approved;
    },
    async details(id, { compact = false } = {}) {
      const job = await store.read(id), runs = [];
      if (compact) return { job: { ...job, rules: undefined, implementation: undefined }, diff: '', runs: [] };
      for (const file of await readdir(join(store.directory(id), 'runs')).catch(error => { if (error.code === 'ENOENT') return []; throw error; })) {
        if (!file.endsWith('.json')) continue;
        const receipt = JSON.parse(await readFile(join(store.directory(id), 'runs', file), 'utf8'));
        const log = await readFile(join(store.directory(id), 'runs', file.replace(/\.json$/, '.log')), 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
        runs.push({ ...receipt, log: log.slice(-64000), truncated: log.length > 64000 });
      }
      return { job, diff: job.headSha ? await git.diff(job) : '', runs: runs.sort((a, b) => a.startedAt.localeCompare(b.startedAt)) };
    },
    async exportCandidate(id, {forRelease=false}={}) {
      return store.lock(id, async () => {
        const job = await store.read(id);
        if (job.status !== 'awaiting_merge') fail('Job is not awaiting merge');
        await evidenceCurrent(job);
        if (job.iteration?.mode==='transfer') await recordedAssessment(job,store);
        const baseSha = job.targetBaseSha || job.baseSha;
        if (job.iteration?.parentId) {
          const parent = await store.read(job.iteration.parentId);
          await evidenceCurrent(parent);
          if (parent.headSha !== job.baseSha) fail('Parent candidate has changed');
        }
        const patch = await git.privateGit(job, ['diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', baseSha, job.headSha, '--'], { raw: true });
        const bundle = { version: 1, id, goal: job.goal, baseSha, headSha: job.headSha, treeSha: job.treeSha, image: job.image, policyHash: job.policyHash, tests: job.tests, review: job.review, manualReview: job.manualReview || null, patch, patchHash: digest(patch), mergePerformed: false, nativeValidation: job.nativeVerification || 'not-performed' };
        if (job.regression) {
          const {caseId,seed,verifier,before,after,beforeProof,afterProof}=job.regression;
          bundle.regression={caseId,seed,verifier,before,after,beforeProof,afterProof};
        }
        if (job.iteration) {
          bundle.experiment={decision:job.iteration.assessment?.decision || 'unverified',summary:job.iteration.assessment || null,
            generation:job.iteration.generation,verifier:job.iteration.manifest?.verifier, releaseEligible:false};
          if (forRelease || job.promotion?.valid) {
            const record=await verifyRelease(job);
            bundle.experiment.binding=record.binding;
            bundle.experiment.releaseEligible=true;
          }
        }
        await atomicJSON(join(store.directory(id), 'candidate-bundle.json'), bundle);
        return bundle;
      });
    },
  };
  return service;
}
