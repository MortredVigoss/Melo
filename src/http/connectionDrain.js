import { Server as TcpServer } from 'node:net';

/**
 * Lets an HTTP server close as soon as its work is done. A connection that is kept alive after its last
 * response would hold it open for seconds. Node's own `server.close()` ends such connections once, at the
 * call, and also cuts a response that has ended but is still on its way out. Create this before the server listens.
 */
export function drainConnections(server) {
  const responses = new Map(); // socket → responses that are not written out yet
  let closing = false;
  const release = socket => { if (closing && !responses.get(socket)) socket.destroySoon(); };
  server.on('connection', socket => {
    responses.set(socket, 0);
    socket.once('close', () => responses.delete(socket));
  });
  server.prependListener('request', ({ socket }, response) => {
    responses.set(socket, (responses.get(socket) || 0) + 1);
    response.once('close', () => {
      if (!responses.has(socket)) return;
      responses.set(socket, responses.get(socket) - 1);
      release(socket);
    });
  });
  return {
    /** Takes no new connection and ends each one when nothing is being written on it. Resolves when all have ended. */
    close() {
      closing = true;
      const closed = new Promise(resolve => TcpServer.prototype.close.call(server, resolve));
      for (const socket of responses.keys()) release(socket);
      return closed;
    },
  };
}
