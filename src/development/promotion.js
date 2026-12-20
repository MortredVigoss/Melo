import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { digest } from './runner.js';
import { createHoldoutSuite } from './holdout.js';
import { checkObservations, evaluateTransfer, readRecord, sealRecord } from './experiment.js';
import { guidePath } from './transferPlan.js';

const fingerprint = value => digest(JSON.stringify(value));
const fail = () => {throw Error('Experiment approval or independent evidence no longer matches');};
const identity = job => {
  // retryId is post-assessment bookkeeping. The child keeps retryOf in
  // its own binding; issuing it must not invalidate the parent's receipt.
  const {retryId,...it}=job.iteration;
  return fingerprint({job:job.id,repository:job.repository,branch:job.branch,goal:job.goal,
    head:job.headSha,tree:job.treeSha,base:job.baseSha,policy:job.policyHash,
    agents:[job.agentId,job.reviewerId],review:job.review,tests:job.tests,
    experiment:it, native:job.nativeVerification});
};

export function confirmVersion(job, headSha, revision) {
  if (!headSha || headSha!==job.headSha || !Number.isSafeInteger(revision) || revision!==job.revision)
    throw Error('Development version changed. Refresh and inspect this revision.');
}

// Published outside the candidate Git database, held separately from the
// editable job record. No expected answer, prompt or model output is exported.
export async function freezeAssessment(job,store) {
  const it=job.iteration;
  if (it?.mode!=='transfer' || it.comparisonState!=='recorded') fail();
  const folder=store.directory(job.id);
  const evidence=await replayEvidence(job,folder);
  const summary=evaluateTransfer(it);
  if (fingerprint(summary)!==fingerprint(it.assessment)) fail();
  const record={version:2,summary,evidence,revision:job.revision,binding:identity(job)};
  await sealRecord(folder,'assessment.json',record);
  return record;
}

async function replayEvidence(job,folder) {
  const it=job.iteration;
  const suite=createHoldoutSuite({seed:await readFile(join(folder,'holdout-seed'),'utf8'),
    batch:it.retryOf ? 2 : it.generation});
  return checkObservations(job,folder,suite,{complete:true});
}

// Consumption boundary shared by repeat budgeting, review and promotion.
// Repeats may use negative evidence but never an unverified job summary.
export async function recordedAssessment(job,store) {
  const it=job.iteration, folder=store.directory(job.id);
  if (it?.mode!=='transfer' || it.comparisonState!=='recorded' || it.inFlight || it.pending || it.invalid) fail();
  const record=await readRecord(folder,'assessment.json');
  if (record.binding!==identity(job) || record.version!==2 ||
      !Number.isSafeInteger(record.revision) || !Number.isSafeInteger(job.revision) ||
      job.revision<=record.revision || record.evidence!==await replayEvidence(job,folder)) fail();
  const summary=evaluateTransfer(it);
  if (fingerprint(summary)!==fingerprint(record.summary) || fingerprint(summary)!==fingerprint(it.assessment)) fail();
  return record;
}

export async function verifiedAssessment(job,store,git,parent) {
  const record=await recordedAssessment(job,store), it=job.iteration;
  const approved=job.manualReview?.revision;
  if (!record.summary.promotable || job.status!=='awaiting_merge' || job.manualReview?.headSha!==job.headSha ||
      !Number.isSafeInteger(approved) || approved<=record.revision || approved>=job.revision ||
      it.generation!==(parent ? 2 : 1) || (it.predecessor || null)!==(parent?.id || null)) fail();
  const m=it.manifest;
  const tool = async (j,sha) => digest(await git.privateGit(j,['show',sha+':'+guidePath],{raw:true}));
  const baseline=await tool(job,job.baseSha);
  if (m.drivers.candidate!==await tool(job,job.headSha) ||
      m.drivers.control!==(parent ? await tool(parent,parent.headSha) : baseline) ||
      (parent && m.drivers.original!==baseline) || m.drivers.control===m.drivers.candidate) fail();
  return record;
}

export async function promotionProof(job,store,git,parent) {
  if (!job.iteration) return null;
  if (job.promotion?.valid!==true || job.promotion.retiredAt || job.promotion.headSha!==job.headSha) fail();
  const record=await verifiedAssessment(job,store,git,parent);
  if (job.promotion.binding!==record.binding || job.promotion.manualReviewHash!==fingerprint(job.manualReview) ||
      !Number.isSafeInteger(job.promotion.revision) || job.promotion.revision <= job.manualReview.revision ||
      job.promotion.revision >= job.revision) fail();
  return record;
}

export function confirmedRelease(job, releases) {
  return releases.find(row=>row.target==='mac' && row.phase==='completed' && row.head===job.headSha &&
    row.receipt?.revision===job.headSha && row.receipt.retained===true && row.canRecover===true);
}
