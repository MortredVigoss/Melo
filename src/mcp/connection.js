import { callFailure } from './callFailure.js';

// A connection that stops again right after it was opened is not opened again by itself: only when it is used.
const STEADY_MS = 60_000;
const QUIET_MS = 30_000;

/**
 * One connection to one MCP server, kept across interruptions.
 *
 * `open({ signal, onClosed })` returns a connected client; aborting `signal` ends it. When the connection is
 * lost it is opened again once. If that fails it stays down, and the next use tries once more. Nothing here
 * decides whether a tool may run, and a call that may already have run is never sent a second time.
 */
export class McpConnection {
  #open; #signal; #ready; #onState; #revive; #link = null; #opening = null; #opened = false; #triedAt = 0;
  busy = 0;
  usedAt = Date.now();

  constructor({ open, signal, ready = async () => {}, onState = () => {}, revive = true }) {
    this.#open = open; this.#signal = signal; this.#ready = ready; this.#onState = onState; this.#revive = revive;
  }
  get connected() { return this.#link !== null; }
  get client() { return this.#link?.client ?? null; }

  /** The working link, or a new one. Callers that arrive together share the attempt. */
  link() {
    if (this.#link) return Promise.resolve(this.#link);
    return this.#opening ??= this.#connect().finally(() => { this.#opening = null; });
  }
  async #connect() {
    this.#signal.throwIfAborted();
    const link = { control: new AbortController(), client: null, closed: false, since: 0, heard: 0, answered: false, calls: 0, asking: null };
    this.#triedAt = Date.now();
    this.#onState(this.#opened ? 'reconnecting' : 'connecting');
    const end = AbortSignal.any([this.#signal, link.control.signal]);
    try {
      link.client = await this.#open({ signal: end, onClosed: () => this.#lose(link) });
      end.throwIfAborted();
      await this.#ready(link.client);
      end.throwIfAborted();
      if (link.closed) throw new Error('The server closed the connection.');
    } catch (error) {
      link.closed = true;
      link.control.abort();
      if (!this.#signal.aborted) this.#onState('unavailable', error);
      throw error;
    }
    link.since = link.heard = Date.now();
    this.#link = link;
    this.#opened = true;
    this.#onState('connected');
    return link;
  }
  #lose(link) {
    if (link.closed) return;
    link.closed = true;
    if (this.#link !== link) return; // still being opened: #connect reports it
    this.#link = null;
    // What is wrong with one request says nothing about the others: calls in progress end on the old connection.
    if (!link.calls) link.control.abort();
    if (this.#signal.aborted) return;
    this.#onState('unavailable');
    if (this.#revive && (link.answered || Date.now() - link.since > STEADY_MS)) this.link().catch(() => {});
  }

  /**
   * Send one call. A request that cannot have reached the tool is sent again over a new connection, once; so
   * is a read. For anything else a missing answer means that nobody knows whether it ran: the error then
   * carries `uncertain`. An error with `executionStarted: false` ran nothing.
   */
  async callTool(name, args, signal, { readOnly = false, seconds } = {}) {
    this.busy++;
    try {
      for (let again = false; ; again = true) {
        signal?.throwIfAborted();
        let link;
        try { link = await untilAborted(this.link(), signal); }
        catch (error) { signal?.throwIfAborted(); throw Object.assign(asError(error), { executionStarted: false }); }
        link.calls++;
        const sessionId = link.client.transport?.sessionId;
        try {
          const result = await link.client.callTool(name, args, signal, { seconds });
          link.answered = true;
          link.heard = Date.now();
          return result;
        } catch (thrown) {
          signal?.throwIfAborted();
          const error = asError(thrown), failure = callFailure(error, { sessionId });
          if (failure.answered) { link.heard = Date.now(); throw error; }
          if (failure.lost) this.#lose(link);
          if (failure.lost && !again && (!failure.started || readOnly)) continue;
          if (!failure.started) error.executionStarted = false; else if (!readOnly) error.uncertain = true;
          throw error;
        } finally { if (!--link.calls && link.closed) link.control.abort(); }
      }
    } finally { this.busy--; this.usedAt = Date.now(); }
  }

  /**
   * Make the reported state true: HTTP gives no sign when a server goes away, so one that has been quiet is
   * asked. One that is down is tried again. A server at work on a call is not asked: it may take one request
   * at a time, and the call itself tells how it went.
   */
  async check({ quiet = QUIET_MS } = {}) {
    const link = this.#link;
    if (!link) return void (Date.now() - this.#triedAt > quiet && await this.link().catch(() => {}));
    if (link.client.transportKind !== 'http' || link.calls || Date.now() - link.heard < quiet) return;
    await (link.asking ??= this.#ask(link).finally(() => { link.asking = null; }));
  }
  async #ask(link) {
    const before = link.heard;
    // It has as long as it had when it was connected.
    try { await link.client.listTools(); link.heard = Date.now(); }
    catch (error) {
      if (callFailure(error).answered) { link.heard = Date.now(); return; }
      if (link.calls || link.heard !== before) return; // a call came in between: slow, or already heard from
      this.#lose(link);
      await this.#opening?.catch(() => {});
    }
  }
}

const asError = value => value instanceof Error ? value : new Error(String(value));
function untilAborted(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/**
 * A connection of its own for every chat, for servers that keep state between calls (a browser and its open
 * page). Opened at the first call, closed when it has been idle for long or when too many are open.
 */
export class ChatConnections {
  #create; #limit; #idle; #open = new Map(); #timer;
  constructor(create, signal, { limit = 8, idle = 60 * 60_000 } = {}) {
    this.#create = create; this.#limit = limit; this.#idle = idle;
    this.#timer = setInterval(() => this.trim(), Math.min(idle, 5 * 60_000));
    this.#timer.unref?.();
    signal.addEventListener('abort', () => { clearInterval(this.#timer); this.#open.clear(); }, { once: true });
  }
  get size() { return this.#open.size; }
  for(chatId) {
    let entry = this.#open.get(chatId);
    this.#open.delete(chatId);
    if (!entry) { const control = new AbortController(); entry = { control, connection: this.#create(control.signal) }; }
    this.#open.set(chatId, entry); // the least recently used one stays first
    entry.connection.usedAt = Date.now();
    this.trim(chatId);
    return entry.connection;
  }
  trim(keep) {
    for (const [chatId, { control, connection }] of [...this.#open]) {
      if (connection.busy || chatId === keep) continue;
      if (this.#open.size <= this.#limit && Date.now() - connection.usedAt < this.#idle) continue;
      this.#open.delete(chatId);
      control.abort();
    }
  }
}
