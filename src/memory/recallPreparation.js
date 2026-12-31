import { freemem } from 'node:os';
import { BuiltinEmbedProvider } from './embedProviders/BuiltinEmbedProvider.js';
import { embeddingProviderOrder } from './embedProviders/createEmbeddingProvider.js';

// Optional, local-only preparation. There is no query text, embedding
// lookup, provider fallback or credential access on this path.
export function createRecallPreparation({
  enqueue = work => setImmediate(work).unref(),
  create = modelDir => new BuiltinEmbedProvider({modelDir}),
  room = () => freemem() > process.memoryUsage().rss,
} = {}) {
  let current;
  const retire = entry => {
    if (!entry || entry !== current) return;
    current = undefined;
    clearTimeout(entry.timer);
    entry.model.releaseUnused();
  };
  return function schedule({enabled,env,home,available}) {
    if (!enabled || env.MELO_MEMORY_RUNTIME === '0' || embeddingProviderOrder(env)[0] !== 'builtin') {
      retire(current);
      return;
    }
    const directory = env.MELO_EMBED_MODEL_DIR || undefined;
    if (current && current.home === home && current.directory === directory) return;
    retire(current);
    const entry = {model:create(directory),directory,home};
    current=entry;
    enqueue(async()=>{
      if (entry!==current) return;
      try {
        if (!room() || !available()) { retire(entry); return; }
        const ready=await entry.model.warm();
        if (entry!==current) { entry.model.releaseUnused(); return; }
        if (ready===false) { retire(entry); return; }
        // An unused cache must not retain the native session indefinitely.
        entry.timer=setTimeout(()=>retire(entry),60_000);
        entry.timer.unref();
      } catch { retire(entry); }
    });
  };
}

export const scheduleRecallPreparation = createRecallPreparation();
