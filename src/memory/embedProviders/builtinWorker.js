import { parentPort, workerData } from 'node:worker_threads';
import { runNativeInference } from './nativeInference.js';
// Inference is local-only even if a dependency attempts an implicit fetch.
globalThis.fetch=async()=>{throw new Error('Network is disabled in Melo local embeddings');};
let extractor;
let queue=Promise.resolve();
let discarding=false;
parentPort.on('message',({id,text,warmOnly,shutdown,discard})=>{
  if (shutdown) {
    discarding ||= discard===true;
    queue=queue.then(async()=>{
      try { await runNativeInference(()=>extractor?.dispose()); } finally { extractor=null; parentPort.close(); }
    });
    return;
  }
  queue=queue.then(async()=>{
    if(discarding){parentPort.postMessage({id,error:'Embedding worker is closing'});return;}
    try {
      const output=await runNativeInference(async()=>{
        // Imported here: loading the native runtime must be counted as well.
        const {pipeline,env}=await import('@huggingface/transformers');
        env.allowRemoteModels=false;env.useBrowserCache=false;
        extractor ||= await pipeline('feature-extraction',workerData.modelDir,{
          local_files_only:true,dtype:'q8',device:'cpu',
          session_options:{intraOpNumThreads:2,interOpNumThreads:1},
        });
        if (warmOnly) return null;
        return extractor(`query: ${text}`,{pooling:'mean',normalize:true,truncation:true,max_length:512});
      });
      if (warmOnly) { parentPort.postMessage({id,vector:true}); return; }
      const native=output.data;
      if(native.length!==384 || ![...native].every(Number.isFinite)) throw new Error('Invalid built-in embedding');
      // Zero extension preserves every cosine distance exactly. The model ID
      // names this representation; old bge-m3 vectors are never compared to it.
      const vector=new Float32Array(1024);vector.set(native);
      parentPort.postMessage({id,vector},[vector.buffer]);
    }catch(error){parentPort.postMessage({id,error:error.message});}
  });
});
