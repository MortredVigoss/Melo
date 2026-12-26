// The token-equivalent window rule lives in the shared core since 2026-11-10 so the
// phone hosts cut pages by the same rule (byte-for-byte port of windowChars).
import { pagePassages, windowChars } from '../../../shared/agent/pageWindow.js';
export { PAGE_WINDOW_TOKENS, windowChars } from '../../../shared/agent/pageWindow.js';

export function pageWindow(content,offset,limit) {
  const start=Number.isSafeInteger(offset)&&offset>=0?offset:0;
  const end=Math.min(content.length,start+limit);
  const hasMore=end<content.length;
  const nextOffset=hasMore && end<=1000000 ? end : null;
  const truncated=start>0||hasMore;
  return {body:content.slice(start,end),nextOffset,truncated,suffix:nextOffset!==null?`\n\n[Content truncated at ${end} characters; continue with offset=${end}.]`:hasMore?'\n[Partial content: reader limit reached.]':''};
}

// One read of a page: the places that have the words asked for, or else the window at the offset.
export function readPart(content,{offset,find},maxChars) {
  const places=pagePassages(content,find,maxChars);
  if(places?.found) return {body:places.text,nextOffset:null,truncated:true,suffix:''};
  const part=pageWindow(content,offset,windowChars(content,offset,maxChars));
  return places&&part.body ? {...part,body:`[${places.note}]\n\n${part.body}`} : part;
}
