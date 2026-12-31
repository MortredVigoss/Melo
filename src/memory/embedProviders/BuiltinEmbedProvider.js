import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { requestEnvironment } from '../../runtime/requestScope.js';
import './nativeInference.js';

const BUILTIN_MODEL_ID='melo:multilingual-e5-small:761b726d:q8:query:pad1024';
const workers=new Map();
const ending=new Map();
let closed=false;
export class BuiltinEmbedProvider {
  constructor({modelDir=requestEnvironment().MELO_EMBED_MODEL_DIR || fileURLToPath(new URL('../../../assets/models/multilingual-e5-small',import.meta.url))}={}) {this.modelDir=modelDir;}
  get modelId(){return BUILTIN_MODEL_ID;}
  get dims(){return 1024;}
  /** True once closeBuiltinEmbeddings ran: a missing vector is then not a failure. */
  get closed(){return closed;}
  async isAvailable(){return ['melo-manifest.json','tokenizer.json','onnx/model_quantized.onnx'].every(f=>existsSync(join(this.modelDir,f)));}
  async embed(text){
    const input=String(text || '').trim().slice(0,8192);
    return input ? this.#send(input,false) : null;
  }
  async warm() { return (await this.#send(null,true)) === true; }
  releaseUnused() {
    const state=workers.get(this.modelDir);
    if (!state || state.claimed || state.warmOwner !== this) return false;
    retireWorker(this.modelDir,state);
    state.worker.postMessage({shutdown:true,discard:true});
    return true;
  }
  async #send(input,warmOnly) {
    if (!await this.isAvailable() || closed) return null;
    let state=workers.get(this.modelDir);
    if(!state){
      const worker=new Worker(new URL('./builtinWorker.js',import.meta.url),{workerData:{modelDir:this.modelDir},execArgv:[]});
      state={worker,pending:new Map(),next:0};workers.set(this.modelDir,state);worker.unref();
      const fail=()=>{for(const item of state.pending.values()){clearTimeout(item.timer);item.resolve(null);}state.pending.clear();if(workers.get(this.modelDir)===state)workers.delete(this.modelDir);};
      worker.on('error',fail);worker.on('exit',fail);
      worker.on('message',message=>{const item=state.pending.get(message.id);if(!item)return;clearTimeout(item.timer);state.pending.delete(message.id);item.resolve(message.error?null:message.vector);if(!state.pending.size && !state.stopping)worker.unref();});
    }
    if (warmOnly) state.warmOwner=this;
    if (warmOnly && state.warm) return state.warm;
    if (!warmOnly) state.claimed=true;
    if(state.pending.size>=100) return null;
    const id=++state.next;state.worker.ref();
    const pending=new Promise(resolve=>{
      const timer=setTimeout(()=>{state.pending.delete(id);resolve(null);if(!state.pending.size && !state.stopping)state.worker.unref();},60000);
      state.pending.set(id,{resolve,timer});state.worker.postMessage(warmOnly ? {id,warmOnly:true} : {id,text:input});
    });
    if (warmOnly) state.warm=pending;
    return pending;
  }
}
// Never terminate the worker, and never exit while it computes: ending a thread
// inside native inference raises an exception that aborts the whole process.
function retireWorker(path,state) {
  workers.delete(path);
  state.stopping=true;state.worker.ref();
  ending.set(state.worker,new Promise(resolve=>state.worker.once('exit',()=>{ending.delete(state.worker);resolve();})));
}
function endWorkers({discard}) {
  for (const [path,state] of [...workers]) retireWorker(path,state);
  // Includes the workers that an earlier call is still ending.
  for (const worker of ending.keys()) worker.postMessage({shutdown:true,discard});
  return Promise.all(ending.values());
}
/** Finishes the queued texts, releases the native session and ends the workers. */
export async function stopBuiltinEmbeddings() { await endWorkers({discard:false}); }
/**
 * For the end of the process or of the thread that owns this module: queued
 * texts get no vector and no worker starts any more. Resolves when the text that
 * is being computed is finished, however long that takes; the caller sets the limit.
 */
export async function closeBuiltinEmbeddings() { closed=true; await endWorkers({discard:true}); }
