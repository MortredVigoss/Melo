import { StringDecoder } from 'node:string_decoder';
import { spawn } from '../runtime/childProcess.js';

export function command(file, args, { cwd, env, signal, timeoutMs = 30000, maxBytes = 8 * 1024 * 1024, onData, input } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason || new Error('Cancelled'));
    const child = spawn(file, args, { cwd, env, stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'pipe'], detached: true });
    if (input != null) {
      child.stdin.on('error', () => {}); // Early process exit is reported by close/error.
      if (typeof input.pipe === 'function') {
        input.on('error', () => stop());
        input.pipe(child.stdin);
        child.on('close', () => input.destroy());
      } else child.stdin.end(input);
    }
    let output = '', bytes = 0, stopped = false, killTimer;
    const stop = () => {
      stopped = true;
      try { process.kill(-child.pid, 'SIGTERM'); } catch {}
      killTimer ||= setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 1000);
      killTimer.unref();
    };
    const timer = setTimeout(stop, timeoutMs);
    // Keep one byte ceiling and diagnostic transcript, but never mix the
    // two pipes when decoding UTF-8 or reading machine-readable output.
    const streams = { stdout: '', stderr: '' };
    const collect = name => {
      const decoder = new StringDecoder('utf8');
      const append = text => { streams[name] += text; output += text; };
      child[name].on('data', chunk => {
        bytes += chunk.length;
        if (bytes > maxBytes) { stop(); return; }
        append(decoder.write(chunk));
        onData?.(chunk);
      });
      child[name].once('end', () => append(decoder.end()));
    };
    collect('stdout');
    collect('stderr');
    signal?.addEventListener('abort', stop, { once: true });
    const cleanup = () => { clearTimeout(timer); clearTimeout(killTimer); signal?.removeEventListener('abort', stop); };
    child.once('error', error => { cleanup(); reject(error); });
    child.once('close', (code, exitSignal) => { cleanup(); resolve({ code, signal: exitSignal, output, ...streams, stopped }); });
  });
}

export function requireSuccess(result) {
  if (result.code !== 0 || result.stopped) throw new Error(result.output.slice(-4000) || `Command failed (${result.code ?? result.signal})`);
  return result.stdout.trim();
}
