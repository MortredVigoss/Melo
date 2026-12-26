import { Client, SdkErrorCode, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { delimiter, dirname } from 'node:path';
import { CALL_SECONDS } from './callTime.js';
import { serverFetch } from './serverFetch.js';
import { toolServerEnvironment, withheldVariablesIn } from '../runtime/childEnvironment.js';
export { mcpResultToToolResult } from './result.js';

export function httpEndpoint(input) {
  const url = new URL(input);
  if (url.username || url.password || url.hash || !(url.protocol === 'https:' ||
    (url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname)))) {
    throw new Error('MCP requires HTTPS or loopback HTTP, without embedded credentials.');
  }
  return url;
}

/** What a local MCP program is given of Melo's own environment, and what its configuration adds. */
export const serverEnvironment = ({ env = {}, inheritEnv = [] }) => toolServerEnvironment({ inherit: inheritEnv,
  declared: { PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter), ...env } });
const PRINTED_KEPT = 8192;
const ANY_LIST = { '~standard': { version: 1, vendor: 'melo',
  validate: value => Array.isArray(value?.tools) ? { value } : { issues: [{ message: 'Expected a list of tools.' }] } } };

// The official SDK owns framing, negotiation, cancellation, and cursor traversal.
export class McpStdioClient {
  constructor({ command, args = [], env = {}, inheritEnv = [], cwd, name = 'mcp-server', url, headers, onClose, onToolsChanged, localTransport, signIn = null, managed = false }) {
    this.signIn = signIn;
    this.transportKind = localTransport ? 'in-process' : url ? 'http' : 'stdio';
    // A cold npx server installs its pinned package before reading initialize.
    this.connectTimeout = this.transportKind === 'stdio' && ['npx', 'npx.cmd'].includes(command) ? 90000 : 15000;
    this.client = new Client({ name: 'melo', version: '1.0' }, {
      // The manager re-lists and applies its allowlist when the catalog changes.
      listChanged: onToolsChanged && { tools: { autoRefresh: false, debounceMs: 0, onChanged: onToolsChanged } },
      versionNegotiation: { mode: url && !managed ? 'auto' : 'legacy' },
    });
    if (localTransport) {
      this.transport=localTransport;
    } else if (url) {
      this.transport = new StreamableHTTPClientTransport(httpEndpoint(url), {
        requestInit: { headers, redirect: 'error' },
        fetch: serverFetch,
        ...signIn?.transport,
      });
    } else {
      this.environment = serverEnvironment({ env, inheritEnv });
      this.transport = new StdioClientTransport({ command, args, cwd: cwd || undefined, env: this.environment, stderr: 'pipe' });
      this.transport.stderr?.on('data', chunk => {
        // Cut between two lines: half a value is not recognized as something Melo gave the server.
        const printed = this.stderrTail + chunk, kept = printed.slice(-PRINTED_KEPT), whole = kept.slice(kept.indexOf('\n') + 1);
        this.stderrTail = kept.length < printed.length && whole.trim() ? whole : kept;
        process.stderr.write(`[mcp:${name}] ${chunk}`);
      });
    }
    this.client.onclose = () => onClose?.();
  }
  stderrTail = '';
  /** Variables the server's own words point to and Melo has, but did not pass to it. */
  missingVariables(text = '') {
    return this.environment ? withheldVariablesIn(`${this.stderrTail}\n${text}`, this.environment) : [];
  }
  // Whatever the SDK calls a refused sign-in, the rest of Melo sees one error for it.
  async #explained(work) { try { return await work; } catch (error) { throw this.signIn ? this.signIn.explain(error) : error; } }
  async connect() {
    await this.#explained(this.client.connect(this.transport, { timeout: this.connectTimeout }));
    return this.client.getServerCapabilities();
  }
  /** Every definition the server offers. One it got wrong is included as it came; the manager leaves it out. */
  async listTools({ timeout = 15000 } = {}) {
    try { return (await this.#explained(this.client.listTools(undefined, { timeout, cache: 'refresh' }))).tools; }
    catch (error) { if (error?.code !== SdkErrorCode.InvalidResult) throw error; }
    // The SDK refuses the whole page for one malformed entry.
    const tools = [], seen = new Set();
    for (let cursor; !seen.has(cursor);) {
      seen.add(cursor);
      const page = await this.client.request({ method: 'tools/list', params: cursor === undefined ? {} : { cursor } }, ANY_LIST, { timeout });
      tools.push(...page.tools);
      cursor = page.nextCursor ?? undefined;
    }
    return tools;
  }
  async callTool(name, args = {}, signal, { seconds = CALL_SECONDS } = {}) {
    signal?.throwIfAborted();
    // Asking for progress is what lets a slow tool say that it is still at work.
    const result = await this.#explained(this.client.callTool({ name, arguments: args },
      { signal, timeout: seconds * 1000, resetTimeoutOnProgress: true, onprogress() {} }));
    this.signIn?.accepted();
    return result;
  }
  async disconnect() {
    let timer;
    try {
      if(this.transport.terminateSession) await Promise.race([this.transport.terminateSession(),
        new Promise(resolve=>{timer=setTimeout(resolve,1000);timer.unref();})]);
    } catch { /* already gone */ }
    finally { clearTimeout(timer); await this.client.close(); }
  }
}
