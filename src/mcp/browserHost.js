// Dedicated host for the browser tools. They are the ones @playwright/mcp offers: that package is a command line
// around the same code in playwright-core, which ships with Melo. Started from here, all chats share one browser
// and its sign-ins, and every chat works in its own pages. Upstream, a second session either cannot start (the
// profile is in use) or sees and closes the pages of the first.
import { createRequire } from 'node:module';
import { SharedBrowser } from './browserPages.js';
import { serveSessions } from './sessionHost.js';

const { tools } = createRequire(import.meta.url)('playwright-core/lib/coreBundle');
const cwd = process.cwd();
const browser = new SharedBrowser(async () => {
  const config = await tools.resolveCLIConfigForMCP({});
  const started = await tools.createBrowserWithInfo(config, { cwd, clientName: 'melo' }, {}, { title: 'melo', workspaceDir: cwd });
  return started.browser.contexts()[0] ?? started.browser.newContext(config.browser.contextOptions);
});

serveSessions(async transport => {
  const session = browser.session();
  const server = await tools.createConnection({}, session.context);
  const send = transport.send;
  const closing = new Set();
  // Upstream ends the whole browser after answering this call; here it is the pages of this chat.
  transport.send = async message => {
    await send(message);
    if (closing.delete(message.id)) await session.close();
  };
  await server.connect(transport);
  const receive = transport.onmessage;
  transport.onmessage = message => {
    if (message.method === 'tools/call') {
      session.used();
      if (message.params?.name === 'browser_close') closing.add(message.id);
    }
    receive(message);
  };
  return () => session.close();
}, { shutdown: () => browser.close() });
