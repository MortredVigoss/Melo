import mediaEndpoints from '../../shared/publicMediaEndpoints.json' with { type: 'json' };
import {mediaPlatformForHost} from '../../../shared/agent/media/publicPlatforms.js';
import {mediaLink} from './mediaPermalink.js';
import {refusing,searchRefused} from './engineRefusals.js';
// A site-qualified web_search may use the public HTML search index. Never
// silently forward a platform-only MCP query to a different provider.
const queryDomain = /(?:^|\s)site:([A-Za-z0-9.-]+)(?=\/|\s|$)/i;
export function platformSite(query) {
  const site=queryDomain.exec(query)?.[1]?.toLowerCase();
  if(!site)return undefined;
  if(mediaPlatformForHost(site))return site;
  const canonical=site.replace(/^(?:www|jingxuan)\./,'');
  return ['douyin.com','xiaohongshu.com','rednote.com','xhslink.cn','xhslink.com'].includes(canonical)?canonical:undefined;
}
// The HTML page of the index refuses on its own; the way through a reader service may still be open.
const INDEX='duckduckgo-html';
/** Posts found by the public index. [] means it was asked and has none; when it could not be asked, that is thrown. */
export async function searchPublicIndex(query,limit,signal,request=fetch){
  const site=platformSite(query);if(!site)return [];
  if(refusing(INDEX))throw Object.assign(new Error('The public search index still refuses automated searches'),{code:'SEARCH_REFUSED',engine:INDEX});
  const end=AbortSignal.timeout(5500),combined=signal?AbortSignal.any([signal,end]):end;
  let response;
  try{
    response=await request(mediaEndpoints.duckDuckGoOrigin+'/html/?q='+encodeURIComponent(query),{signal:combined,credentials:'omit',redirect:'error',headers:{'user-agent':'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0 Safari/537.36'}});
    // 202 is how it answers a caller it takes for a robot; 403 and 429 say the same.
    if([202,403,429].includes(response.status)){await response.body?.cancel();throw searchRefused(INDEX,'HTTP '+response.status);}
    if(!response.ok){await response.body?.cancel();throw new Error('HTTP '+response.status);}
    const chunks=[];let size=0;for await(const chunk of response.body){size+=chunk.byteLength;if(size>650000)return [];chunks.push(chunk);}
    const {JSDOM}=await import('jsdom');const dom=new JSDOM(Buffer.concat(chunks).toString('utf8'));
    try{
      const results=[],seen=new Set(),found=dom.window.document.querySelectorAll('.result__a');
      // A page without results that does not say it found none is no search.
      if(!found.length && !/\bNo (?:more )?results\b/iu.test(dom.window.document.body?.textContent || ''))throw searchRefused(INDEX);
      for(const a of found){
        let url;try{url=new URL(a.getAttribute('href'),mediaEndpoints.duckDuckGoOrigin);if(['duckduckgo.com','html.duckduckgo.com'].includes(url.hostname)&&url.pathname==='/l/')url=new URL(url.searchParams.get('uddg'));}catch{continue;}
        if(url.protocol!=='https:' || url.username || url.password || url.port || !(url.hostname===site || url.hostname.endsWith('.'+site)))continue;
        if(mediaPlatformForHost(site) && !mediaLink(url.href)?.id)continue;
        if(!mediaPlatformForHost(site) && !(/\/video\/\d{8,25}(?:\/|$)|\/(?:explore|discovery\/item)\/[a-f0-9]{24}(?:\/|$)/i.test(url.pathname)||(/^xhslink\./.test(site)&&/^\/(?:o\/|a\/)?[a-z0-9]+\/?$/i.test(url.pathname))))continue;
        if(seen.has(url.href))continue;seen.add(url.href);
        results.push({title:a.textContent.trim().slice(0,300),url:url.href,snippet:(a.closest('.result')?.querySelector('.result__snippet')?.textContent||'').trim().slice(0,500)});
        if(results.length>=limit)break;
      }return results;
    }finally{dom.window.close();}
  }catch(error){
    signal?.throwIfAborted();
    throw error?.code==='SEARCH_REFUSED'?error:Object.assign(new Error('The public search index could not be reached ('+String(error?.message || error)+')'),{code:'SEARCH_UNREACHABLE'});
  }
}
