import { readFile,writeFile } from 'node:fs/promises';
const css=await readFile(new URL('../desktop-ui/tokens.css',import.meta.url),'utf8');
const values=Object.fromEntries([...css.matchAll(/--visual-([a-z0-9-]+):\s*(#[a-f0-9]{6});/g)].map(row=>[row[1],row[2]]));
const sceneValues=Object.fromEntries([...css.matchAll(/--scene-([a-z0-9-]+):\s*(#[a-f0-9]{6});/g)].map(row=>[row[1],row[2]]));
let output='// Generated from desktop-ui/tokens.css by scripts/generate-visual-tokens.js.\nconst defaults = Object.freeze('+JSON.stringify(values,null,2)+');\n'+
"export function visualColor(name) {\n  const authored = typeof document !== 'undefined' && typeof getComputedStyle === 'function' ? getComputedStyle(document.documentElement).getPropertyValue('--visual-'+name).trim() : '';\n  return authored || defaults[name];\n}\n"+
"export function visualRgb(name) {\n  const color = visualColor(name);\n  if (/^#[a-f0-9]{6}$/i.test(color)) return [1,3,5].map(offset=>parseInt(color.slice(offset,offset+2),16)).join(',');\n  const values=color?.match(/^rgba?\\(([^)]+)\\)/)?.[1].split(',').slice(0,3).map(v=>v.trim());\n  return values?.join(',') || [1,3,5].map(offset=>parseInt(defaults[name].slice(offset,offset+2),16)).join(',');\n}\n";
output+='\nconst sceneDefaults = Object.freeze('+JSON.stringify(sceneValues,null,2)+');\n'+
"export function sceneColor(name) {\n  const authored = typeof document !== 'undefined' && typeof getComputedStyle === 'function' ? getComputedStyle(document.documentElement).getPropertyValue('--scene-'+name).trim() : '';\n  return authored || sceneDefaults[name];\n}\n";
const path=new URL('../src/shared/visualTokens.js',import.meta.url);
if(process.argv.includes('--check')) {if(await readFile(path,'utf8')!==output)throw new Error('Visual tokens are stale');}
else await writeFile(path,output);

// The standalone opening also runs inside a file-scoped WKWebView. Embed only
// its own tokens, so it need not read the rest of the application bundle.
const openingPath = new URL('../desktop-ui/opening/index.html', import.meta.url);
const opening = await readFile(openingPath, 'utf8');
const palette = [...css.matchAll(/(  --opening-[a-z0-9-]+: [^;]+;)/g)].map(match => match[1]).join('\n');
const block = /<style id="opening-palette">[\s\S]*?<\/style>/;
if (!palette || !block.test(opening)) throw new Error('Opening palette or stylesheet placeholder is missing');
const themedOpening = opening.replace(block, '<style id="opening-palette">:root {\n' + palette + '\n}</style>');
if (process.argv.includes('--check')) {
  if (opening !== themedOpening) throw new Error('Opening palette is stale');
} else if (opening !== themedOpening) {
  await writeFile(openingPath, themedOpening);
}
