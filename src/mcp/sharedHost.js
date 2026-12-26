import { spawn } from '../runtime/childProcess.js';

/**
 * One local program that serves several MCP sessions at once, over the IPC channel Node gives a child. There is
 * no port, so nothing else on this computer can reach it. The program side is sessionHost.js.
 */
export function sharedHost({ command, args = [], cwd, env, name }, signal) {
  let child = null, next = 0;
  const sessions = new Map();
  function start() {
    const own = child = spawn(command, args, { cwd: cwd || undefined, env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    const ended = () => {
      if (child === own) child = null;
      for (const [id, session] of [...sessions]) if (session.child === own) { sessions.delete(id); session.transport.onclose?.(); }
    };
    own.once('error', ended).once('exit', ended);
    own.on('message', ({ session, message, closed } = {}) => {
      const target = sessions.get(session);
      if (!target) return;
      if (closed) { sessions.delete(session); target.transport.onclose?.(); }
      else target.transport.onmessage?.(message);
    });
    own.stderr.on('data', chunk => process.stderr.write(`[mcp:${name}] ${chunk}`));
    return own;
  }
  signal.addEventListener('abort', () => {
    const own = child;
    if (!own?.connected) return;
    own.disconnect(); // the program closes what it opened and exits
    setTimeout(() => { if (own.exitCode === null) own.kill('SIGKILL'); }, 8000).unref();
  }, { once: true });
  return {
    /** An MCP transport for one new session. */
    open() {
      const id = ++next;
      const post = (entry, body) => new Promise((resolve, reject) => {
        if (!entry?.child.connected) reject(Object.assign(new Error('The program is not running.'), { code: 'NOT_CONNECTED' }));
        else entry.child.send({ session: id, ...body }, error => error ? reject(error) : resolve());
      });
      const transport = {
        async start() { signal.throwIfAborted(); sessions.set(id, { child: child ?? start(), transport }); },
        send: message => post(sessions.get(id), { message }),
        async close() {
          const entry = sessions.get(id);
          if (!entry) return;
          sessions.delete(id);
          await post(entry, { closed: true }).catch(() => {});
          transport.onclose?.();
        },
      };
      return transport;
    },
  };
}
