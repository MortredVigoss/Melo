import { readFile } from 'node:fs/promises';

// Standalone pages use the same shared modules as the main renderer.
// Keep the fixture server restricted to this module chain.
const modules = new Map(['runtimeMessages', 'locale', 'quotedText', 'loopContract'].map(name => {
  const path = '/shared/agent/' + name + '.js';
  return [path, new URL('../..' + path, import.meta.url)];
}));

export async function serveRuntimeMessages(req, res) {
  const file = modules.get(new URL(req.url, 'http://fixture').pathname);
  if (!file) return false;
  const body = await readFile(file);
  res.writeHead(200, { 'content-type': 'text/javascript' });
  res.end(body);
  return true;
}
