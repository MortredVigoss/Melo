// The sign-in to one remote MCP server.
//
// The protocol itself (finding the authorization server, registering Melo there, PKCE, exchanging and renewing
// tokens) is the MCP SDK's. This file decides when it runs: a sign-in page opens only when the user asks for it,
// a token is renewed by itself, and one that cannot be renewed ends in SignInRequired. Tokens leave this file in
// the Authorization header of requests to the server they were issued for, and nowhere else.
import { isDeepStrictEqual } from 'node:util';
import { randomBytes } from 'node:crypto';
import { auth, AuthorizationServerMismatchError, computeScopeUnion, discoverOAuthServerInfo, extractWWWAuthenticateParams, InsufficientScopeError, IssuerMismatchError, OAuthError, OAuthErrorCode,
  refreshAuthorization, RegistrationRejectedError, SdkHttpError, UnauthorizedError } from '@modelcontextprotocol/client';
import { createNetworkGuard, isAddressError } from '../../web/networkGuard.js';
import { awaitCallback, CALLBACK_URL } from './callback.js';
import { serverFetch } from '../serverFetch.js';
import { SignInStorageError } from './signInStore.js';

const RENEW_BEFORE_MS = 60_000;
const REQUEST_MS = 20_000;
const SIGN_IN_MS = 10 * 60_000;

/** Nothing ran: the user has to sign in first. */
export class SignInRequired extends Error {
  constructor(message = 'This service needs the user to sign in.') { super(message); this.name = 'SignInRequired'; this.executionStarted = false; }
}
/** A sign-in that did not work out, with the reason the settings page shows. */
class SignInFailed extends Error { constructor(reason) { super(reason); this.reason = reason; } }

const loopback = url => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
/**
 * Requests to the addresses a server names for its sign-in. They come from the server, so they must not lead
 * into the local network, unless the server itself is there.
 */
function signInFetch(serverUrl, signal) {
  const server = new URL(serverUrl), guard = createNetworkGuard();
  const isLocal = url => guard.check(url).then(() => false, error => { if (error.code === 'LOCAL_ADDRESS') return true; if (isAddressError(error)) throw error; return false; });
  let serverIsLocal;
  return async (input, init) => {
    const url = new URL(input);
    if (url.protocol !== 'https:' && !(loopback(server) && loopback(url))) throw new Error('Sign-in addresses have to use HTTPS.');
    if (await isLocal(url.href) && !await (serverIsLocal ??= isLocal(server.href))) throw new Error('The service names a sign-in address on the local network.');
    return fetch(url, { ...init, signal: AbortSignal.any([AbortSignal.timeout(REQUEST_MS), ...(init?.signal ? [init.signal] : []), ...(signal ? [signal] : [])]) });
  };
}

export class ServerSignIn {
  #name; #url; #store; #saved = null; #entry = null; #access = Promise.resolve(); #revocation = null; #renewing = null; #refusal = {}; #needed = false; #more = false; #flow = null; #failure = null;
  #sentWith = new WeakMap(); // response → the token its request carried
  /** Called after the user signed in (`signedIn`) or out: the connection has to be opened again. */
  onChange = async () => {};

  constructor({ name, url, store }) { this.#name = name; this.#url = new URL(url).href; this.#store = store; }
  get url() { return this.#url; }
  get store() { return this.#store; }

  /** What the settings page shows. Holds no token and no secret. */
  async view() {
    const { tokens, app } = await this.#load();
    const status = this.#flow ? 'pending' : this.#needed ? 'needed' : tokens ? this.#more ? 'more' : 'signed-in' : app ? 'needed' : 'none';
    return { status, signedIn: !!tokens, ...(this.#revocation && !tokens ? {revocation:this.#revocation} : {}), ...(this.#failure && !this.#flow ? { problem: this.#failure } : {}), clientId: app?.client_id || '', hasSecret: !!app?.client_secret, scope: app?.scope || '', callbackUrl: CALLBACK_URL };
  }

  // ── Requests to the server ──────────────────────────────────────────────

  /** Options for the SDK's HTTP transport. */
  get transport() {
    return {
      authProvider: { token: () => this.#token(), onUnauthorized: ({ response }) => this.#refused(response) },
      fetch: async (url, init) => {
        const bearer = new Headers(init?.headers).get('authorization');
        if (bearer) {
          const {tokens} = await this.#load();
          if (!tokens || bearer !== `Bearer ${tokens.access_token}`) throw new SignInRequired('The selected sign-in changed.');
        }
        const response = await serverFetch(url, init);
        this.#sentWith.set(response, new Headers(init?.headers).get('authorization'));
        return response;
      },
    };
  }
  async #token() {
    const { tokens, expiresAt } = await this.#load();
    // When renewing fails for another reason than the sign-in itself, the server decides about the old token.
    if (tokens?.refresh_token && expiresAt - Date.now() < RENEW_BEFORE_MS) await this.#renew().catch(error => { if (error instanceof SignInRequired) throw error; });
    return this.#saved.tokens?.access_token;
  }
  async #refused(response) {
    this.#refusal = extractWWWAuthenticateParams(response);
    const { tokens } = await this.#load(), sent = this.#sentWith.get(response);
    if (tokens && sent !== `Bearer ${tokens.access_token}`) return; // renewed while this request was on its way
    if (!tokens?.refresh_token) { if (tokens) await this.#save({ tokens: undefined }); throw this.#require(); }
    await this.#renew();
  }
  /** `error` as the caller should see it: SignInRequired when the reason is the sign-in. */
  explain(error) {
    if (error instanceof SignInRequired) return error;
    if (error instanceof InsufficientScopeError) {
      // One operation lacks a permission. The sign-in itself is good, and everything else goes on.
      this.#refusal = { ...this.#refusal, scope: error.requiredScope };
      this.#more = true;
      return new SignInRequired('This service needs further permission. The user has to sign in again and allow it.');
    }
    if (error instanceof UnauthorizedError || (error instanceof SdkHttpError && error.status === 401)) return this.#require();
    return error;
  }
  #require(message) { this.#needed = true; return new SignInRequired(message); }
  /** The service carried out a call: whatever it said about this sign-in before no longer holds. */
  accepted() { if (this.#saved?.tokens) this.#needed = false; }

  /** One renewal at a time: many services accept a refresh token only once. */
  #renew() { return this.#renewing ??= this.#renewNow().finally(() => { this.#renewing = null; }); }
  async #renewNow() {
    const source = this.#saved;
    const { discovery, client, resource, tokens } = source;
    // While the request is on its way the user may sign out, sign in again or name another application. What
    // comes back then belongs to a sign-in that is over: it changes nothing here and is ended at the service.
    const replaced = () => this.#saved.tokens !== tokens;
    const goOn = () => { if (!this.#saved.tokens) throw new SignInRequired('The user signed out of this service.'); };
    let next;
    try {
      next = await refreshAuthorization(discovery.authorizationServerUrl, { metadata: discovery.authorizationServerMetadata,
        clientInformation: client, refreshToken: tokens.refresh_token, resource, fetchFn: signInFetch(this.#url) });
    } catch (error) {
      if (!(error instanceof OAuthError) || ![OAuthErrorCode.InvalidGrant, OAuthErrorCode.InvalidClient, OAuthErrorCode.UnauthorizedClient].includes(error.code)) throw error;
      // Another Melo process with the same data may have used this refresh token first.
      await this.#load();
      if (replaced()) return goOn();
      await this.#save({ tokens: undefined, ...(error.code === OAuthErrorCode.InvalidGrant ? {} : { client: undefined }) });
      throw this.#require('The sign-in to this service has ended.');
    }
    if (replaced()) { void this.#revoke(next, client, discovery); return goOn(); }
    try { await this.#save(received(next, tokens),source); }
    catch (error) {
      await this.#load();
      if (replaced()) { void this.#revoke(next,client,discovery); return goOn(); }
      throw error;
    }
  }

  // ── The user's sign-in ──────────────────────────────────────────────────

  /** Opens a sign-in. Resolves to the page the user has to visit; the rest happens when the browser comes back. */
  async start({ language, port } = {}) {
    this.cancel();
    const saved = await this.#load(), control = new AbortController(), state = randomBytes(32).toString('base64url');
    const flow = this.#flow = { control, close: () => {} };
    this.#failure = null;
    const timer = setTimeout(() => this.#end(flow, 'expired'), SIGN_IN_MS);
    timer.unref?.();
    flow.close = () => clearTimeout(timer);
    try {
      const fetchFn = signInFetch(this.#url, control.signal), { resourceMetadataUrl } = this.#refusal;
      const found = await discoverOAuthServerInfo(this.#url, { resourceMetadataUrl, fetchFn });
      const metadata = found.authorizationServerMetadata, app = saved.app;
      if (!metadata) throw new SignInFailed('no-sign-in');
      if (!app && !metadata.registration_endpoint) throw new SignInFailed('own-app');
      const callback = await awaitCallback({ state, language, port, fixed: !!app, onReturn: params => this.#returned(flow, params) })
        .catch(error => { throw error.code === 'EADDRINUSE' ? new SignInFailed('port') : error; });
      flow.close = () => { clearTimeout(timer); callback.close(); };
      if (this.#flow !== flow) { callback.close(); throw new SignInFailed('cancelled'); }

      // A registration is reused as long as it names the same return address and still leads back here.
      const kept = !saved.doubted && saved.client?.redirect_uris?.includes(callback.url) ? saved.client : undefined;
      // The user's own application belongs to the service it was first used with; its secret goes nowhere else.
      let client = app ? { client_id: app.client_id, client_secret: app.client_secret, issuer: app.issuer || metadata.issuer } : kept, verifier, page;
      const got = {
        discovery: { authorizationServerUrl: String(found.authorizationServerUrl), authorizationServerMetadata: metadata, resourceMetadata: found.resourceMetadata, resourceMetadataUrl: resourceMetadataUrl?.toString() },
      };
      const methods = metadata.token_endpoint_auth_methods_supported;
      // Melo cannot keep a secret of its own, so it registers as a public application wherever that is offered.
      const metadataForMelo = { client_name: 'Melo', redirect_uris: [callback.url], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
        ...(!methods || methods.includes('none') ? { token_endpoint_auth_method: 'none' } : {}) };
      flow.provider = {
        redirectUrl: callback.url,
        clientMetadata: metadataForMelo,
        state: () => state,
        discoveryState: () => got.discovery,
        saveDiscoveryState: value => { got.discovery = value; },
        saveResourceUrl: value => { got.resource = value; },
        clientInformation: () => client,
        ...(app ? {} : { saveClientInformation: value => { client = value; } }),
        tokens: () => undefined,
        saveTokens: value => { got.tokens = value; },
        saveCodeVerifier: value => { verifier = value; },
        codeVerifier: () => verifier,
        redirectToAuthorization: value => { page = value; },
        invalidateCredentials: () => {},
      };
      flow.finish = async params => {
        await auth(flow.provider, { serverUrl: this.#url, authorizationCode: params.get('code'), iss: params.get('iss') ?? undefined, fetchFn });
        control.signal.throwIfAborted();
        await this.#save({ ...received(got.tokens), discovery: got.discovery, resource: got.resource, client, doubted: undefined, ...(app ? { app: { ...app, issuer: client.issuer } } : {}) }, saved);
      };
      const wanted = app?.scope || computeScopeUnion(saved.tokens?.scope, this.#refusal.scope) || undefined;
      await auth(flow.provider, { serverUrl: this.#url, scope: wanted, fetchFn });
      if (this.#flow !== flow) throw new SignInFailed('cancelled');
      if (!page || !(page.protocol === 'https:' || (page.protocol === 'http:' && loopback(page) && loopback(new URL(this.#url))))) throw new SignInFailed('address');
      flow.reused = !app && !!kept;
      return { url: page.href };
    } catch (error) {
      const reason = failureOf(error);
      this.#end(flow, reason);
      throw Object.assign(new Error('Sign-in could not be started.'), { reason });
    }
  }
  async #returned(flow, params) {
    if (this.#flow !== flow) return false;
    if (params.has('error') || params.getAll('code').length !== 1) { this.#end(flow, params.get('error') === 'access_denied' ? 'denied' : 'refused'); return false; }
    try { await flow.finish(params); }
    catch (error) { this.#end(flow, failureOf(error)); return false; }
    this.#needed = this.#more = false; this.#refusal = {};
    if (this.#flow !== flow) return true; // stopped at the last moment: signed in, but nothing is to be connected
    this.#end(flow);
    void Promise.resolve(this.onChange({ signedIn: true })).catch(() => {});
    return true;
  }
  #end(flow, problem = null) {
    if (this.#flow !== flow) return;
    this.#flow = null;
    this.#failure = problem === 'cancelled' ? null : problem;
    flow.control.abort();
    // A service that has forgotten Melo's registration says so on its own page, and the browser never comes back.
    // Nobody can tell that from a page the user closed, so the next sign-in registers anew.
    if (flow.reused && ['expired', 'cancelled', 'refused'].includes(problem)) this.#save({ doubted: true }).catch(() => {});
    // The page that came back still gets its answer.
    setImmediate(() => flow.close());
  }
  cancel() { if (this.#flow) this.#end(this.#flow, 'cancelled'); }

  /** Forgets the sign-in here and asks the service to end it there. The registration stays for the next time. */
  async signOut() {
    const result = await this.#leave();
    await this.onChange({ signedIn: false });
    return result;
  }
  async #leave(change = {}, original = null) {
    this.cancel();
    const source = original ?? await this.#load();
    const { tokens, client, discovery } = source;
    await this.#save({ tokens: undefined, expiresAt: undefined, ...change },source);
    this.#failure = null; this.#more = false; this.#needed = false;
    const revocation = tokens && !await this.#revoke(tokens,client,discovery) ? 'unconfirmed' : null;
    this.#revocation = revocation;
    return revocation ? {revocation} : {};

  }
  async #revoke({ refresh_token: refresh, access_token: access }, client, discovery) {
    const endpoint = discovery?.authorizationServerMetadata?.revocation_endpoint;
    if (!endpoint || !client) return false;
    const body = new URLSearchParams({ token: refresh || access, client_id: client.client_id, ...(client.client_secret ? { client_secret: client.client_secret } : {}) });
    try {
      const response=await signInFetch(this.#url)(endpoint, { method:'POST', redirect:'error', body });
      await response.body?.cancel();
      return response.ok;
    } catch { return false; }
  }
  /** An application the user registered at the service. An empty id goes back to automatic registration. */
  async useApp({ clientId = '', clientSecret, scope = '' }) {
    const saved = await this.#load(), {app} = saved, secret = clientSecret || (app?.client_id === clientId ? app.client_secret : undefined);
    const result = await this.#leave({ client: undefined, doubted: undefined,
      app: clientId ? { client_id: clientId, ...(secret ? { client_secret: secret } : {}), ...(scope ? { scope } : {}) } : undefined },saved);
    await this.onChange({ signedIn:false });
    return result;
  }

  // ── Storage ─────────────────────────────────────────────────────────────

  #serial(operation) {
    const result = this.#access.then(operation);
    this.#access = result.catch(() => {});
    return result;
  }

  // Reads and writes are ordered within this instance. Always consult the
  // shared store before a request or a settings read, including after logout
  // in another process. Preserve identity only for an unchanged snapshot.
  #load() {
    return this.#serial(async () => {
      const entry = await this.#store.get(this.#name);
      if (!this.#saved || !isDeepStrictEqual(entry, this.#entry)) {
        if (this.#saved) {
          this.#more = this.#needed = false;
          this.#refusal = {};
          this.#revocation = null;
        }
        this.#entry = entry;
        this.#saved = entry?.url === this.#url ? entry : {url:this.#url};
      }
      return this.#saved;
    });
  }

  #save(change, source = this.#saved) {
    return this.#serial(async () => {
      if (source !== this.#saved) throw new SignInStorageError('The sign-in changed.');
      const next = JSON.parse(JSON.stringify({...source,...change}));
      await this.#store.set(this.#name, next, {expected:this.#entry});
      this.#saved = this.#entry = next;
      this.#revocation = null;
    });
  }
}

const received = (tokens, before = {}) => ({ tokens: { ...tokens, scope: tokens.scope ?? before.scope }, expiresAt: tokens.expires_in ? Date.now() + tokens.expires_in * 1000 : undefined });
/** A reason the settings page has words for. What a service wrote is not passed on: nobody knows what is in it. */
function failureOf(error) {
  if (error instanceof SignInFailed) return error.reason;
  if (error instanceof SignInStorageError) return 'storage';
  if (error?.name === 'AbortError') return 'cancelled';
  if (error instanceof RegistrationRejectedError) return 'own-app';
  if (error instanceof AuthorizationServerMismatchError || error instanceof IssuerMismatchError) return 'address';
  if (error instanceof OAuthError) return 'refused';
  return 'unreachable';
}
