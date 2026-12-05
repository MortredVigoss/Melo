// Dedicated stdio host. Upstream 2.3 looks for Chrome 131 under the process
// user's home before consulting Puppeteer. Use a private renderer profile so
// an old installation cannot take precedence over the locked browser.
import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import release from 'markdown2pdf-mcp/package.json' with { type: 'json' };
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectChromeBinary } from '../services/browser/meloChrome.js';
import { MarkdownPdfServer } from 'markdown2pdf-mcp';

const userDirectory = homedir();
const rendererProfile = mkdtempSync(join(tmpdir(), 'melo-pdf-'));
process.on('exit', () => rmSync(rendererProfile, { recursive: true, force: true }));
const systemChrome = detectChromeBinary();
if (systemChrome && existsSync(systemChrome)) process.env.PUPPETEER_EXECUTABLE_PATH ||= systemChrome;
process.env.M2P_OUTPUT_DIR ||= userDirectory;
process.env.PUPPETEER_CACHE_DIR ||= join(userDirectory, '.cache', 'puppeteer');
process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'] = rendererProfile;
// Keep Melo's two existing tool IDs, input contracts and per-call approvals.
const converter = new MarkdownPdfServer();
const server = new Server({ name: 'markdown2pdf', version: release.version }, { capabilities: { tools: {} } });
const common = {
  outputFilename: { type: 'string', description: 'Optional destination PDF filename.' },
  paperFormat: { type: 'string', enum: ['letter', 'a4', 'a3', 'a5', 'legal', 'tabloid'] },
  paperOrientation: { type: 'string', enum: ['portrait', 'landscape'] },
  paperBorder: { type: 'string', pattern: '^[0-9]+(\\.[0-9]+)?(cm|mm|in|px)$' },
  watermark: { type: 'string', maxLength: 15, pattern: '^[A-Z0-9\\s-]+$' },
};
const tools = [
  ['create_pdf_from_markdown', 'markdown', 'Render Markdown text as a PDF.'],
  ['create_pdf_from_markdown_file', 'filePath', 'Render a local Markdown file as a PDF.'],
].map(([name, field, description]) => ({
  name, description, inputSchema: {
    type: 'object', properties: { [field]: { type: 'string' }, ...common },
    required: [field], additionalProperties: false,
  },
}));
server.setRequestHandler('tools/list', () => ({ tools }));
server.setRequestHandler('tools/call', async ({ params }) => {
  const tool = tools.find(item => item.name === params.name);
  const args = params.arguments || {};
  const field = tool?.inputSchema.required[0];
  if (!field || typeof args[field] !== 'string' || !args[field].trim()) {
    return { isError: true, content: [{ type: 'text', text: 'Expected Markdown text or a file path for a supported PDF tool.' }] };
  }
  const options = Object.fromEntries(Object.keys(common).filter(key => Object.hasOwn(args, key)).map(key => [key, args[key]]));
  options.outputFilename ??= 'pdf_' + randomUUID() + '.pdf';
  return converter.handleCreatePdf({ ...options, [field === 'filePath' ? 'inputPath' : 'markdown']: args[field] });
});
await server.connect(new StdioServerTransport());
