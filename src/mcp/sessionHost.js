/**
 * The program side of sharedHost.js: serve every session Melo opens over the IPC channel. `open(transport)`
 * connects an MCP server to the transport and returns how to end that session.
 */
export function serveSessions(open, { shutdown = async () => {} } = {}) {
  const sessions = new Map();
  let newest = 0;
  const post = body => { if (process.connected) process.send(body, () => {}); };
  function begin(id) {
    newest = id;
    const transport = {
      async start() {},
      async send(message) { post({ session: id, message }); },
      async close() { sessions.delete(id); post({ session: id, closed: true }); transport.onclose?.(); },
    };
    const entry = { transport, order: Promise.resolve().then(() => open(transport)).then(end => { entry.end = end; }) };
    entry.order.catch(error => { console.error(error?.message || error); void transport.close(); });
    sessions.set(id, entry);
    return entry;
  }
  process.on('message', ({ session, message, closed } = {}) => {
    const entry = sessions.get(session) || (closed || session <= newest ? null : begin(session));
    if (!entry) return;
    entry.order = entry.order.then(async () => {
      if (!closed) return void entry.transport.onmessage?.(message);
      sessions.delete(session);
      entry.transport.onclose?.();
      await entry.end?.();
    }).catch(() => {});
  });
  // Melo has gone, or has switched this server off.
  process.once('disconnect', () => {
    setTimeout(() => process.exit(0), 5000).unref();
    Promise.resolve().then(shutdown).catch(() => {}).finally(() => process.exit(0));
  });
}
