import { createServer } from 'node:http';
import { serverText } from '../../shared/serverText.js';

// An application the user registered names its return address in advance, so the port has to stay the same.
const PORT = 47683;
const PATH = '/mcp/callback';
export const CALLBACK_URL = `http://127.0.0.1:${PORT}${PATH}`;

const listen = (server, port) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
});

/**
 * Waits on this computer for the browser to come back from a sign-in page.
 *
 * `onReturn(params)` gets the query of the one request that carries `state`, and resolves to whether the sign-in
 * succeeded. Everything else that reaches the port is turned away without effect.
 */
export async function awaitCallback({ state, onReturn, fixed = false, language, port = PORT }) {
  let used = false;
  const server = createServer(async (request, response) => {
    const reply = (status, id) => {
      response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'content-security-policy': "default-src 'none'", connection: 'close' });
      response.end(serverText(id, {}, language));
    };
    const url = new URL(request.url || '/', 'http://127.0.0.1');
    if (request.method !== 'GET' || url.pathname !== PATH) return reply(404, 'mcpSignInUnknown');
    const states = url.searchParams.getAll('state');
    if (used || states.length !== 1 || states[0] !== state) return reply(400, 'mcpSignInUnknown');
    used = true;
    const done = await onReturn(url.searchParams).catch(() => false);
    reply(done ? 200 : 400, done ? 'mcpSignInDone' : 'mcpSignInFailed');
  });
  try { await listen(server, port); }
  catch (error) { if (error.code !== 'EADDRINUSE' || fixed) throw error; await listen(server, 0); }
  server.unref();
  return { url: `http://127.0.0.1:${server.address().port}${PATH}`, close: () => { server.close(); server.closeIdleConnections(); } };
}
