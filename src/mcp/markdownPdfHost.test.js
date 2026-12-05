import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import parsePdf from 'pdf-parse/lib/pdf-parse.js';
import { McpStdioClient } from './client.js';
import { buildEffectiveMcpServers } from './presets.js';

test('bundled PDF accepts both saved tool IDs and produces readable files', { timeout: 60000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'melo-pdf-acceptance-'));
  const preset = buildEffectiveMcpServers({}, { enableMarkdown2PdfMcp: true }).markdown2pdf;
  const client = new McpStdioClient({ ...preset, cwd: dir, env: { M2P_OUTPUT_DIR: dir } });
  t.after(async () => { try { await client.disconnect(); } finally { await rm(dir, {recursive: true, force: true}); } });
  await client.connect();
  const inline = 'create_pdf_from_markdown', file = 'create_pdf_from_markdown_file';
  assert.deepEqual((await client.listTools()).map(tool => tool.name).sort(), [inline, file]);
  assert.ok((await client.callTool(inline, { filePath: 'absent.md' })).isError);
  assert.ok((await client.callTool('batch_create_pdf', {})).isError);
  const marker = 'Verified local Markdown';
  const markdown = '# ' + marker + '\n\n```js\nconst n = 7;\n```\n\n' + 'Test paragraph.\n\n'.repeat(140);
  await writeFile(join(dir, 'input.md'), markdown);
  for (const [name, input] of [[inline, { markdown }], [file, { filePath: 'input.md' }]]) {
    const outputFilename = name + '.pdf';
    const response = await client.callTool(name, { ...input, outputFilename, paperFormat: 'a4' });
    assert.ok(!response.isError, response.content[0]?.text);
    const result = await parsePdf(await readFile(join(dir, outputFilename)));
    assert.ok(result.numpages > 1);
    assert.ok(result.text.includes(marker) && result.text.includes('const n = 7;'));
    assert.doesNotMatch(result.info.Creator, /HeadlessChrome\/131\./);
  }
});
