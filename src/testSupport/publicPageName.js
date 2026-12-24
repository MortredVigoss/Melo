// Imported by a test, or loaded into a test server with `node --import`: the name `public-page.test`
// resolves to a public address, and connections to it reach a page server on
// this machine. The address check itself runs unchanged.
import { lookup } from 'node:dns/promises';
import { Socket } from 'node:net';
import { _setLookupForTests } from '../web/networkGuard.js';

export const PUBLIC_PAGE_NAME = 'public-page.test';
_setLookupForTests(async (host, options) => host === PUBLIC_PAGE_NAME ? [{ address: '8.8.8.8', family: 4 }] : lookup(host, options));

const connect = Socket.prototype.connect;
Socket.prototype.connect = function connectFixture(...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (options?.host === PUBLIC_PAGE_NAME) options.lookup = (_host, { all }, callback) => all ? callback(null, [{ address: '127.0.0.1', family: 4 }]) : callback(null, '127.0.0.1', 4);
  return connect.apply(this, args);
};
