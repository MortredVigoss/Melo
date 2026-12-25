import { escapeHtml as esc, t } from './i18n.js';
import { groupForSettings, neuralGroups, neuralEntries } from './neuralShell.js';
import { renderLanguageControl } from './languageControls.js';
import { renderAgentAvatar } from './agentAvatar.js';
import { visualRgb } from '../src/shared/visualTokens.js';

const paths = {
  new:'M10 4H5q-2 0-2 2v13q0 2 2 2h13q2 0 2-2v-6M9 15l1-4L19 2l3 3-9 9Z',
  search:'M16 16l5 5M10 3a7.3 7.3 0 1 0 .01 0',
  chat:'M4 4h16v13H9l-5 4Z',
  projects:'M2 7q0-2 2-2h5l2 2h9q2 0 2 2v9q0 2-2 2H4q-2 0-2-2V7M2 10h20',
  agents:'M4 21a7 7 0 0 1 14 0M11 3a4 4 0 1 0 .01 0M17 3a4 4 0 0 1 0 8m1 3q4 1 4 6',
  knowledge:'M12 6q-5-3-10-1v14q5-2 10 1 5-3 10-1V5Q17 3 12 6v14',
  system:'M3 6h4m5 0h9M3 18h10m5 0h3M9 3a3 3 0 1 0 .01 0m7 12a3 3 0 1 0 .01 0',
  panel:'M4 4h16v16H4ZM9 4v16',next:'m9 6 6 6-6 6',stars:'M12 2v20M2 12h20M5 5l14 14M5 19 19 5'
};
const glyph = key => `<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" stroke="currentColor" fill="none" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[key]}"/></svg>`;
export function sidebarToggle(){
  return `<button class="rail-toggle" type="button" data-rail-toggle aria-label="${esc(t('切换侧栏'))}">${glyph('panel')}</button>`;
}

export function renderReadingSidebar(data,group,{overview,expanded,still}){
  const active = data.settings, open = expanded && group;
  const entries = key => neuralEntries(data,key);
  // One row is current: the open page's own item, else its overview, else the
  // closed group that holds it. A remembered chat or project does not count
  // while another page is open.
  const [fresh,all,search,...recent]=entries('chat');
  const projectRows=entries('projects');
  const projects=projectRows.slice(1,6);
  const opened={chat:active.selectedChatId,projects:active.selectedProjectId,agent:active.selectedAgentId}[active.activeView];
  const list=open ? (open==='chat'?[all,...recent]:open==='projects'?projectRows:entries(open)) : [];
  const shown=[fresh,search,...(open?list:[...projects,...recent])];
  const current=opened&&shown.find(item=>item.id===opened)||shown.find(item=>item.selected);
  const currentGroup=!overview&&!current&&groupForSettings(active);
  function row(item,kind=''){
    const selected=!overview&&item===current;
    return `<button type="button" class="rail-row neural-branch" data-action="${item.action}" ${item.attrs} ${selected?'aria-current="page"':''} title="${esc(item.name)}">${kind?glyph(kind):''}<span>${esc(item.name)}</span></button>`;
  }
  function section(id){
    const module=neuralGroups.find(m=>m.id===id);
    return `<button type="button" class="rail-row neural-cluster" data-action="neural-group" data-group="${id}" aria-expanded="${open===id}" ${currentGroup===id?'aria-current="page"':''}>${glyph(id)}<span class="neural-cluster-copy"><strong>${esc(module.name)}</strong></span>${glyph('next')}</button>`;
  }
  return `<aside class="reading-sidebar" data-neural-key="reading-nav" aria-label="${esc(t('工作空间'))}">
    <div class="rail-brand"><button type="button" data-action="neural-overview">${glyph('stars')}melo</button>${sidebarToggle()}</div>
    <nav class="rail-primary">${row(fresh,'new')}${row(search,'search')}${['chat','projects','agents','knowledge','system'].map(section).join('')}</nav>
    <div class="rail-history" data-neural-key="rail-${open||'recent'}">
      ${open?list.map(item=>row(item)).join(''):`${projects.length?`<h3>${t('项目')}</h3>${projects.map(item=>row(item,'projects')).join('')}`:''}
      ${recent.length?`<h3>${t('最近')}</h3>${recent.map(item=>row(item)).join('')}`:''}`}
    </div>
    <footer><button class="local-profile-trigger" data-action="settings-open" type="button" title="${esc(t('个人资料与设置'))}">${renderAgentAvatar(data.profile,esc,28)}<span>${esc(data.profile?.name||t('本机用户'))}</span></button>
    ${renderLanguageControl()}<button type="button" data-action="neural-motion" title="${esc(t('切换持续动效与静态模式'))}" aria-pressed="${still}">${glyph('stars')}</button></footer>
  </aside>`;
}

// No graph on the home screen. Only the portrait and a single seeded star field.
let sky, observer;
function paintSky(canvas){
  const w=canvas.clientWidth,h=canvas.clientHeight;
  if(!w||!h)return;
  const pixel=Math.min(2,window.devicePixelRatio||1);
  const ctx=canvas.getContext('2d');if(!ctx)return;
  canvas.width=w*pixel;canvas.height=h*pixel;ctx.scale(pixel,pixel);
  let seed=7206;
  const rand=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296);
  const colors=['files','compute','create'].map(k=>visualRgb('execution-'+k));
  ctx.globalCompositeOperation='lighter';
  for(let i=0;i<Math.min(w*19,23600);i++){
    const u=rand(),x=u*w,y=i%7 ? h*(.69-.52*u+(rand()+rand()+rand()-1.5)*(.12+.25*rand())) : rand()*h;
    const r=i%7?.2+rand()**5*.88:.21+rand()**9*1.7;
    const ink=colors[i%3],a=rand()**2*(i%7?.56:.92);
    ctx.fillStyle=`rgba(${ink},${a})`; ctx.fillRect(x,y,r,r);
    if(r>1.4){
      const g=ctx.createRadialGradient(x,y,0,x,y,9);
      g.addColorStop(0,`rgba(${ink},${a*.55})`);g.addColorStop(1,'transparent');
      ctx.fillStyle=g;ctx.fillRect(x-9,y-9,18,18);
    }
  }
  ctx.lineWidth=.7;
  for(let i=0;i<3;i++){
    ctx.strokeStyle=`rgba(${colors[0]},${.22-i*.066})`;
    ctx.beginPath();ctx.ellipse(w*.5,h*.45,Math.min(w*.37,h*.58)+i*16,Math.min(h*.24,w*.2)+i*9,-.3,0,2*Math.PI);ctx.stroke();
  }
}
export function syncReadingShell(app,still){
  const root=app.querySelector('.reading-shell');
  root.classList.toggle('is-still',still);
  if(!root.dataset.boundRail){
    root.dataset.boundRail='true';
    root.addEventListener('click',e=>{
      if(e.target.closest('.reading-sidebar [data-action]:not([data-action=neural-group],[data-action=neural-motion])')){
        document.querySelector('#execution-war-room:not([hidden]) [data-war-close]')?.click();
      }
      if(e.target.closest('[data-rail-toggle]')) root.toggleAttribute('data-folded');
      if(matchMedia('(max-width:700px)').matches && e.target.closest('.reading-sidebar [data-action]:not([data-action=neural-group],[data-action=neural-motion])')) root.removeAttribute('data-folded');
      const action=e.target.closest('[data-rail-method]');
      if(action){
        const picker=action.closest('.llm-connection-navigation').querySelector('[data-action=llm-method]');
        picker.value=action.dataset.railMethod;
        picker.dispatchEvent(new Event('change',{bubbles:true}));
      }
    });
  }
  const home=root.querySelector('.reading-sky');
  if(home===sky)return;
  observer?.disconnect();sky=home;
  if(home){
    const canvas=document.createElement('canvas');home.replaceChildren(canvas);
    observer=new ResizeObserver(()=>paintSky(canvas));observer.observe(home);
  }
}
