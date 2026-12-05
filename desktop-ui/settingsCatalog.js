// Node renders settings directly from disk. In the desktop window the same
// public presets arrive with the initial document, including on older WebKit.
function readCatalog() {
  if (import.meta.url.startsWith('file:') && globalThis.process?.versions?.node) {
    const { readFileSync } = globalThis.process.getBuiltinModule('node:fs');
    const load = name => JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8'));
    return { billingTemplates: load('./billingTemplates.json'), hostedMcpPresets: load('./hostedMcpPresets.json') };
  }
  const block = globalThis.document?.getElementById('melo-settings-catalog');
  if (!block) return {};
  try {
    return JSON.parse(block.textContent) ?? {};
  } catch {
    return {};
  }
}

const catalog = readCatalog();
export const billingTemplates = Array.isArray(catalog.billingTemplates) ? catalog.billingTemplates : [];
export const hostedMcpPresets = catalog.hostedMcpPresets ?? {};
