// A remote MCP server with a sign-in, as the standard describes it: protected resource metadata, authorization
// server metadata, dynamic registration, PKCE, refresh tokens that work once. The test plays the browser.
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';

const random = prefix => `${prefix}-${randomBytes(12).toString('hex')}`;

/**
 * `registration`  false: only applications listed in `apps` ({ id: { secret, redirect } }) may sign in
 * `anonymous`     true: anybody may connect and list tools, only a call needs the sign-in (as Google's servers do)
 * `metadata`      false: nothing says where to sign in; the service knows tokens only
 * `lifetime`      seconds an access token is valid
 *
 * In `state`: `hold` is awaited before a token is renewed, `refuse` answers every call with 401.
 */
export async function startOAuthMcpServer(t, { registration = true, apps = {}, anonymous = false, metadata = true, lifetime = 3600, methods = ['none', 'client_secret_post'], scopes = ['read'], port = 0 } = {}) {
  const clients = new Map(Object.entries(apps)), codes = new Map(), access = new Map(), refresh = new Map();
  const state = { registrations: 0, refreshes: 0, revoked: [], calls: [], requests: [], needScope: null, authorizeQuery: null, hold: null, refuse: false, headers: null };
  let origin;
  const server = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    const url = new URL(request.url, origin);
    state.requests.push(`${request.method} ${url.pathname}`);
    const send = (status, body, headers = {}) => { response.writeHead(status, { 'content-type': 'application/json', ...headers }); response.end(body === undefined ? '' : JSON.stringify(body)); };
    if (!metadata && url.pathname.startsWith('/.well-known/')) return send(404, {});
    if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) return send(200, { resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: scopes });
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return send(200, { issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, revocation_endpoint: `${origin}/revoke`,
        ...(registration ? { registration_endpoint: `${origin}/register` } : {}), response_types_supported: ['code'], code_challenge_methods_supported: ['S256'],
        grant_types_supported: ['authorization_code', 'refresh_token'], token_endpoint_auth_methods_supported: methods });
    }
    if (url.pathname === '/register' && registration) {
      state.registrations++;
      const body = JSON.parse(raw), id = random('client');
      clients.set(id, { redirect: body.redirect_uris[0] });
      return send(201, { ...body, client_id: id });
    }
    if (url.pathname === '/authorize') {
      const q = url.searchParams, client = clients.get(q.get('client_id'));
      state.authorizeQuery = Object.fromEntries(q);
      if (!client || client.redirect !== q.get('redirect_uri') || q.get('code_challenge_method') !== 'S256') return send(400, { error: 'invalid_request' });
      const code = random('code');
      codes.set(code, { client: q.get('client_id'), challenge: q.get('code_challenge'), redirect: q.get('redirect_uri'), scope: q.get('scope'), resource: q.get('resource') });
      const back = new URL(q.get('redirect_uri'));
      if (state.deny) back.searchParams.set('error', 'access_denied'); else back.searchParams.set('code', code);
      back.searchParams.set('state', q.get('state'));
      response.writeHead(302, { location: back.href }); return response.end();
    }
    if (url.pathname === '/token') {
      const q = new URLSearchParams(raw), client = clients.get(q.get('client_id'));
      if (!client || (client.secret && client.secret !== q.get('client_secret'))) return send(401, { error: 'invalid_client' });
      const issue = scope => {
        const tokens = { access_token: random('access'), refresh_token: random('refresh'), token_type: 'Bearer', expires_in: state.lifetime ?? lifetime, scope };
        access.set(tokens.access_token, { scope, until: Date.now() + (state.lifetime ?? lifetime) * 1000 }); refresh.set(tokens.refresh_token, { scope, client: q.get('client_id') });
        return send(200, tokens);
      };
      if (q.get('grant_type') === 'refresh_token') {
        state.refreshes++;
        const grant = refresh.get(q.get('refresh_token'));
        if (!grant || grant.client !== q.get('client_id')) return send(400, { error: 'invalid_grant' });
        refresh.delete(q.get('refresh_token'));
        await state.hold;
        return issue(grant.scope);
      }
      const code = codes.get(q.get('code')); codes.delete(q.get('code'));
      const proof = createHash('sha256').update(q.get('code_verifier') || '').digest('base64url');
      if (!code || code.client !== q.get('client_id') || code.redirect !== q.get('redirect_uri') || code.challenge !== proof || code.resource !== `${origin}/mcp`) return send(400, { error: 'invalid_grant' });
      return issue(code.scope);
    }
    if (url.pathname === '/revoke') { const token = new URLSearchParams(raw).get('token'); state.revoked.push(token); refresh.delete(token); return send(200, {}); }
    if (url.pathname !== '/mcp') return send(404, {});
    if (request.method !== 'POST') return send(405, {});
    const message = JSON.parse(raw), token = access.get(request.headers.authorization?.replace('Bearer ', ''));
    const refused = extra => send(401, { error: 'unauthorized' }, { 'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"${extra}` });
    state.headers = request.headers;
    if (!(token && token.until > Date.now()) && !(anonymous && message.method !== 'tools/call')) return refused('');
    if (message.method === 'tools/call' && state.refuse) return refused('');
    if (message.method === 'tools/call' && state.needScope && !token.scope?.split(' ').includes(state.needScope)) {
      return send(403, { error: 'insufficient_scope' }, { 'www-authenticate': `Bearer error="insufficient_scope", scope="${state.needScope}"` });
    }
    if (message.id === undefined) return send(202);
    const answer = result => send(200, { jsonrpc: '2.0', id: message.id, result });
    if (message.method === 'initialize') return answer({ protocolVersion: '2025-11-25', serverInfo: { name: 'oauth', version: '1' }, capabilities: { tools: {} } });
    if (message.method === 'tools/list') return answer({ tools: [{ name: 'note', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }] });
    if (message.method === 'tools/call') { state.calls.push(message.params.arguments); return answer({ content: [{ type: 'text', text: 'saved' }] }); }
    return send(200, { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'unknown method' } });
  });
  server.listen(port, '127.0.0.1'); await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `${origin}/mcp`, origin, state, clients, expire: () => { for (const row of access.values()) row.until = 0; }, forget: () => { access.clear(); refresh.clear(); },
    /** Sign-ins the service still accepts. */ live: () => refresh.size,
    /** What the user does in the browser: opens the page, agrees, is sent back to Melo. */
    visit: async page => { const response = await fetch(page); return { status: response.status, text: await response.text(), url: response.url }; } };
}
