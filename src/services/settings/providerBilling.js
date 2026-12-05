// Declarative management APIs are optional. Inference keys are never reused implicitly.
import { loadConfig, saveConfig, withConfigLock } from '../../config.js';
const capabilities = ['costs','balance','projects','limits','setLimit'];
const bad = message => { throw new Error(message); };
function secureURL(value) {
  const u = new URL(value);
  if (u.protocol !== 'https:' || u.username || u.password || u.hash) bad('Billing API must use HTTPS without embedded credentials.');
  return u;
}
export function validateBilling(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || JSON.stringify(raw).length > 32000) bad('Invalid billing connector.');
  const url = secureURL(raw.baseUrl);
  if (url.search) bad('Put billing query parameters in the capability description.');
  const schema = { version:1, baseUrl:url.href.replace(/\/+$/, ''), authHeader:raw.authHeader || 'Authorization', authPrefix:raw.authPrefix ?? 'Bearer ', capabilities:{} };
  if (!/^[a-z0-9-]{1,80}$/i.test(schema.authHeader) || /[\r\n]/.test(schema.authPrefix) || schema.authPrefix.length>50) bad('Invalid billing authentication header.');
  for (const [name, c] of Object.entries(raw.capabilities || {})) {
    if (!capabilities.includes(name) || !c || typeof c !== 'object' || !String(c.path||'').startsWith('/') || String(c.path).startsWith('//') || String(c.path).includes('://')) bad('Invalid billing capability.');
    const method = c.method || 'GET';
    if (!(name === 'setLimit' ? ['POST','PATCH','PUT'] : ['GET','POST']).includes(method)) bad('Invalid billing method.');
    if (Object.keys(c.headers||{}).some(k=>k.toLowerCase()===schema.authHeader.toLowerCase() || !/^[a-z0-9-]{1,80}$/i.test(k)) || Object.values(c.headers||{}).some(v=>typeof v!=='string'||/[\r\n]/.test(v))) bad('Invalid billing headers.');
    if (!c.fields || Object.keys(c.fields).length>20 || Object.values(c.fields).some(v=>typeof v !== 'string' || v.length>250)) bad('Billing response fields are required.');
    schema.capabilities[name] = { ...c, method };
  }
  return schema;
}
function values(object, path) {
  if (!path) return [object];
  return path.split('.').reduce((rows,k)=>rows.flatMap(row=>k==='*' ? Array.isArray(row)?row:[] : row && Object.hasOwn(row,k)?[row[k]]:[]),[object]);
}
function render(value, vars, encode = false) {
  if (typeof value==='string') {
    const exact=/^\{\{([A-Za-z]+)\}\}$/.exec(value);
    if (exact && !encode) { if(!Object.hasOwn(vars,exact[1]))bad('Missing billing parameter: '+exact[1]);return vars[exact[1]]; }
    return value.replace(/\{\{([A-Za-z]+)\}\}/g,(_,key)=>{if(!Object.hasOwn(vars,key))bad('Missing billing parameter: '+key);return encode?encodeURIComponent(String(vars[key])):String(vars[key]);});
  }
  if (Array.isArray(value)) return value.map(v=>render(v,vars));
  if (value && typeof value==='object') return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,render(v,vars)]));
  return value;
}
export async function queryBilling({schema,key,operation,parameters={},confirm}, {fetcher=fetch,signal}={}) {
  const s=validateBilling(schema), capability=s.capabilities[operation];
  if (!capability) bad('This connection has no configured official API for this capability.');
  if (operation==='setLimit' && confirm!=='apply-provider-limit') bad('Confirm the official limit change explicitly.');
  if (typeof key!=='string' || !key || /[\r\n]/.test(key)) bad('Save a billing credential with the required permissions first.');
  const vars=Object.fromEntries(Object.entries(parameters).filter(([k,v])=>/^[A-Za-z]+$/.test(k) && ['string','number','boolean'].includes(typeof v)));
  const url=secureURL(s.baseUrl+render(capability.path,vars,true));
  if(url.origin!==new URL(s.baseUrl).origin)bad('Billing credential destination changed.');
  for(const [k,v] of Object.entries(render(capability.query||{},vars)))for(const item of Array.isArray(v)?v:[v])url.searchParams.append(k,String(item));
  const response=await fetcher(url,{method:capability.method,redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(15000)]):AbortSignal.timeout(15000),headers:{...capability.headers,[s.authHeader]:s.authPrefix+key,'content-type':'application/json'},...(capability.body?{body:JSON.stringify(render(capability.body,vars))}:{})});
  if(!response.ok)bad(`Billing API rejected the request (HTTP ${response.status}). Check management permissions and parameters.`);
  const reader=response.body.getReader();let size=0;const chunks=[];
  try { while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>2*1024*1024)bad('Billing response exceeds the size limit.');chunks.push(value);} }
  finally { await reader.cancel(); }
  const json=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const rawRows=values(json,capability.rows||'');
  const rows=rawRows.slice(0,1000).map(row=>Object.fromEntries(Object.entries(capability.fields).map(([label,path])=>{
    const value=values(row,path)[0]; return [label,typeof value==='number'||typeof value==='boolean'?value:typeof value==='string'?value.slice(0,250):null];
  })));
  const continuation=capability.hasMore && !values(json,capability.hasMore)[0] ? null : capability.next?values(json,capability.next)[0]:null;
  return {operation,rows,partial:Boolean(continuation) || rawRows.length>1000,next:typeof continuation==='string'?continuation.slice(0,250):null,recordedAt:new Date().toISOString(),source:'provider',note:'Provider records may be delayed. They are shown separately, never added to local estimated usage.'};
}
export async function connectionBilling(body) {
  const config=await loadConfig(), profile=config.llmProfiles?.[body.id];
  if(!profile)bad('Connection not found.');
  const result=await queryBilling({schema:profile.billingConnector,key:profile.billingKey,operation:body.operation,parameters:body.parameters,confirm:body.confirm});
  await withConfigLock(async()=>{const fresh=await loadConfig(),current=fresh.llmProfiles?.[body.id];if(!current || current.revision!==profile.revision)bad('Connection changed while querying billing.');await saveConfig({...fresh,llmProfiles:{...fresh.llmProfiles,[body.id]:{...current,billingSnapshot:result}}},{skipModelNormalize:true});});
  return result;
}
