import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { billingTemplates, hostedMcpPresets } from '../desktop-ui/settingsCatalog.js';

const marker = '<script id="melo-settings-catalog" type="application/json">';
export function updateSettingsCatalog(html, data) {
  const start = html.indexOf(marker);
  const end = html.indexOf('</script>', start + marker.length);
  if (start < 0 || end < 0 || html.indexOf(marker, start + marker.length) >= 0) {
    throw new Error('Expected one settings catalog block in desktop-ui/index.html');
  }
  // A JSON script is an HTML raw-text element. A literal </script> can end
  // that element even when it occurs inside a JSON string.
  const text = JSON.stringify(data).replace(/[<>&\u2028\u2029]/gu,
    char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
  return html.slice(0, start + marker.length) + text + html.slice(end);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const path = new URL('../desktop-ui/index.html', import.meta.url);
  const current = await readFile(path, 'utf8');
  const next = updateSettingsCatalog(current, { billingTemplates, hostedMcpPresets });
  if (next !== current) {
    if (process.argv.includes('--check')) throw new Error('Run npm run generate:settings-catalog to refresh desktop-ui/index.html');
    await writeFile(path, next);
  }
}
