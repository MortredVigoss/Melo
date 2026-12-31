import { isAbsolute, resolve } from 'node:path';
import { getTool } from './registryCore.js';

// Only declarations on host tools can create edges. A dependency can deny
// work, never grant it. It applies within one response, not to a later user
// request for a new view of the object.
export const publishesFile = Object.freeze({kind:'publication',field:'path'});
export const readsFile = Object.freeze({kind:'read',field:'path'});

// Use only the definitions offered to this model round. A change in
// capability or tool visibility must remove its instructions as well.
export function batchInstructions(tools) {
  const names = kind => tools.filter(tool => tool.resourceAccess?.kind === kind)
    .map(tool => tool.functionName || tool.id).join(' or ');
  const publishers=names('publication'), readers=names('read');
  const guidance = ['Use known targets directly. Discover only missing targets. Request independent reads together.'];
  if (publishers && readers) guidance.push(
    `Melo supports ordered batches. When a fresh readback is required, emit one ordered batch: ${publishers} THEN ${readers} for the same path, both calls in ONE response. The host sequences them, checks each permission, and skips the read if publication or version validation fails. Otherwise reuse the verified receipt.`);
  guidance.push('Wait for a result before constructing calls whose arguments need it.');
  return guidance.join(' ');
}

export function planBatch(proposals, root) {
  const publications=new Map(), ready=[];
  for (const proposal of proposals) {
    // Retain negative evidence from a rejected producer, but never re-admit it.
    const declaration=(proposal.tool || getTool(proposal.callRef?.name))?.resourceAccess;
    const name=declaration && proposal.args?.[declaration.field];
    const target=typeof name==='string' && name
      ? isAbsolute(name) ? resolve(name) : root ? resolve(root,name) : null
      : null;
    const after=target && declaration.kind==='read' ? publications.get(target) : null;
    if (target && declaration.kind==='publication') publications.set(target,{target,index:proposal.tool?ready.length:-1});
    if (proposal.tool) ready.push({id:proposal.id,tool:proposal.tool,args:proposal.args,after});
  }
  return ready;
}

// The version belongs to the publishing host, not the wire call. A tool
// response that only *claims* success cannot satisfy a verification edge.
export function publicationFor(edge, results) {
  if (!edge) return null;
  const previous=results[edge.index]?.result;
  const meta=previous?.meta;
  if (previous?.ok!==true || meta?.verified!==true || meta.readBack!==true || meta.verification?.method!=='readback' ||
      meta.executionStarted!==true || meta.lexicalPath!==edge.target || meta.replayed ||
      !meta.path || !meta.fileStamp || !meta.fileVersion) return null;
  return Object.freeze({path:meta.path,stamp:meta.fileStamp,version:meta.fileVersion});
}
