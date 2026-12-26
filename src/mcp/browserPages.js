import { EventEmitter } from 'node:events';

/**
 * One browser window and one set of sign-ins for every chat, and separate pages for each of them. A session
 * sees the pages it opened, the ones those pages opened, and nothing else.
 */
export class SharedBrowser {
  #launch; #context = null; #spare = []; #sessions = new Set(); #owner = new WeakMap(); #creating = new Set(); #last = null;
  /** @param {() => Promise<Object>} launch Starts the browser and returns its browser context. */
  constructor(launch) { this.#launch = launch; }

  #running() {
    if (this.#context) return this.#context;
    const gone = () => {
      if (this.#context !== running) return;
      this.#context = null;
      for (const session of this.#sessions) session.ended();
    };
    const running = this.#context = this.#launch().then(context => {
      this.#spare = context.pages(); // the blank page a new window opens with
      context.on('page', page => { void this.#arrived(page); });
      context.once('close', gone);
      return context;
    }).catch(error => { gone(); throw error; });
    return running;
  }
  async #arrived(page) {
    const opener = await page.opener().catch(() => null);
    // A page a session asks for is announced before the request returns.
    await Promise.allSettled([...this.#creating]);
    if (this.#owner.has(page) || page.isClosed()) return;
    // One the user opened by hand goes to the chat that used the browser last.
    (this.#owner.get(opener) ?? this.#last)?.adopt(page);
  }
  session() {
    const events = new EventEmitter(), pages = new Set();
    let view = null;
    const session = {
      adopt: page => {
        this.#owner.set(page, session);
        pages.add(page);
        page.once('close', () => pages.delete(page));
        events.emit('page', page);
      },
      ended: () => { if (!view) return; view = null; pages.clear(); events.emit('close'); },
      /** The browser as this session sees it. */
      context: async () => {
        const context = await this.#running();
        this.#sessions.add(session);
        this.#last = session;
        if (view) return view;
        for (const page of this.#spare.splice(0)) if (!page.isClosed()) session.adopt(page);
        const own = {
          pages: () => [...pages],
          newPage: async () => {
            const creating = context.newPage();
            this.#creating.add(creating);
            try { const page = await creating; session.adopt(page); return page; }
            finally { this.#creating.delete(creating); }
          },
          close: () => session.close(),
        };
        for (const method of ['on', 'once', 'off', 'addListener', 'removeListener']) own[method] = (event, listener) => {
          (['page', 'close'].includes(event) ? events : context)[method](event, listener);
          return view;
        };
        return view = new Proxy(context, { get(target, key) {
          if (Object.hasOwn(own, key)) return own[key];
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        } });
      },
      used: () => { this.#last = session; },
      /** Close this session's pages, and the browser when nobody else is using it. */
      close: async () => {
        const closing = [...pages];
        const active = view !== null;
        session.ended();
        this.#sessions.delete(session);
        if (this.#last === session) this.#last = null;
        if (!active) return;
        if (!this.#sessions.size) await this.close(); else await Promise.allSettled(closing.map(page => page.close()));
      },
    };
    return session;
  }
  async close() {
    const running = this.#context;
    this.#context = null;
    for (const session of this.#sessions) session.ended();
    await (await running?.catch(() => null))?.close();
  }
}
