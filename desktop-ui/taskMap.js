import { t } from './i18n.js';
import { visualColor } from '../src/shared/visualTokens.js';

const states = new Set(['running','completed','failed','cancelled','interrupted']);
const time = value => Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;

// Only operations and public pipeline receipts can introduce a node. Never infer
// a tool from a prompt, an actor's role, a pending approval, or the current tab.
export function taskTimeline(scene, modules) {
  const known = new Set(modules.map(m => m.id));
  const start = time(scene?.startedAt);
  const end = time(scene?.finishedAt);
  const records = [];
  for (const list of [scene?.operations, scene?.pipeline]) for (const row of list || []) {
    if (!known.has(row.module) || !states.has(row.status) || row.id === 'reply:render') continue;
    if ((row.runId && row.runId !== scene.runId) || (row.chatId && row.chatId !== scene.chatId)) continue;
    const first = time(row.startedAt), last = time(row.finishedAt);
    const at = first ?? last;
    if (end != null && at != null && at > end) continue;
    if (!first && (row.status === 'cancelled' || row.status === 'interrupted')) continue;
    records.push({id:row.id, module:row.module, at, last, status:row.status});
  }
  records.sort((a,b)=>(a.at ?? Infinity) - (b.at ?? Infinity));
  return {records, start, end, duration:start != null && end > start ? end - start : 0};
}

export function modulesAt(timeline, position = null) {
  const {records,start,end,duration} = timeline;
  const atEnd = position == null || !duration || position >= duration;
  const byModule = new Map();
  for (const row of records) {
    if (!atEnd && (row.at == null || row.at > start + position)) continue;
    const node = byModule.get(row.module) || {id:row.module, ids:[], active:false, failed:false, interrupted:false};
    node.ids.push(row.id);
    const running = atEnd ? end == null && row.status === 'running'
      : row.last != null && row.last > start + position;
    node.active ||= running;
    if (!running && (atEnd || row.last != null)) {
      node.failed ||= row.status === 'failed';
      node.interrupted ||= ['cancelled','interrupted'].includes(row.status);
    }
    byModule.set(row.module,node);
  }
  return [...byModule.values()];
}

export function taskLayout(count,width,height,zoom=1) {
  const narrow=width<600;
  const points = [
    [], [[.5,.42]],
    [[.26,.51],[.74,.32]],
    narrow ? [[.194,.602],[.5,.197],[.806,.602]] : [[.19,.54],[.5,.31],[.81,.52]],
    narrow ? [[.25,.18],[.75,.18],[.75,.666],[.25,.666]] : [[.14,.54],[.38,.27],[.62,.54],[.86,.27]],
    narrow ? [[.18,.21],[.5,.16],[.82,.21],[.71,.67],[.29,.67]] : [[.115,.55],[.305,.29],[.5,.55],[.695,.29],[.885,.55]]
  ][count];
  const radius = Math.min(height * [0,.316,.24,.222,.171,.155][count],
    width * (narrow ? [0,.27,.202,.146,.159,.12] : [0,.22,.165,.128,.103,.08])[count]);
  return points.map(([u,v]) => ({x:width*u,y:height*v,r:radius*zoom}));
}

export function createTaskMap(host, modules, {inspect,clock,onReplay}) {
  const doc=host.ownerDocument, win=doc.defaultView;
  const surface=host.querySelector('.task-surface'), labels=host.querySelector('.task-labels');
  const slider=host.querySelector('input'), play=host.querySelector('[data-map-play]');
  const counter=host.querySelector('output'), track=host.querySelector('.task-track');
  const reset=host.querySelector('[data-map-reset]');
  const reduced=win.matchMedia?.('(prefers-reduced-motion: reduce)');
  let timeline=taskTimeline(null,modules), position=null, key='', current=[], signature='', focus='', zoom=1;
  let playing=false, open=false, visible=true, still=false, disposed=false, renderer=null, pending=false;
  let raf=0, last=0, elapsed=0, width=0,height=0, dirty=true;
  let transition=null, layout=[];
  const calm=()=>still||reduced?.matches;
  function resize() {
    width=surface.clientWidth; height=surface.clientHeight;
    if (!width || !height) return;
    renderer?.resize(width,height);
    transition=null;
    layout=taskLayout(current.length,width,height,zoom);
    place(); schedule();
  }
  function place(){
    dirty=true;
    layout.forEach(({x,y,r},i)=>{
      const button=labels.children[i];
      if(!button)return;
      button.style.left=x+'px'; button.style.top=y+'px';
      button.style.setProperty('--node-size',Math.max(44,2*r)+'px');
      button.style.setProperty('--label-shift',Math.min(height-y-34,r*.87+11)+'px');
    });
  }
  function project() {
    current=modulesAt(timeline,position);
    const next=current.map(m=>[m.id,m.active,m.failed,m.interrupted,m.ids.length].join(':')).join(',');
    host.hidden=!timeline.records.length;
    if(next!==signature) {
      signature=next;
      const old=layout;
      const buttons=current.map(node=>{
        const spec=modules.find(item=>item.id===node.id);
        const button=labels.querySelector('[data-module="'+node.id+'"]') || doc.createElement('button');
        button.type='button'; button.dataset.module=node.id;
        button.style.setProperty('--module-ink',visualColor('execution-'+node.id));
        const status=node.active?'●':node.failed?'!':node.interrupted?'–':'✓';
        button.dataset.active=String(node.active);
        const name=t(spec.name);
        button.setAttribute('aria-label',name+' · '+t('{count} 条记录',{count:node.ids.length}));
        const span=doc.createElement('span');span.textContent=status+' '+name;
        button.replaceChildren(span); return button;
      });
      const selected=doc.activeElement?.dataset?.module;
      labels.replaceChildren(...buttons);
      if(selected)buttons.find(b=>b.dataset.module===selected)?.focus({preventScroll:true});
      resize();
      if(playing && !calm() && old.length && layout.length>old.length){
        transition={start:elapsed,from:old,to:layout};
      }
    }
    track.hidden=!timeline.duration || !timeline.records.some(row=>row.at!=null);
    slider.max=String(timeline.duration);
    slider.value=String(position??timeline.duration);
    counter.textContent=clock(position??timeline.duration)+' / '+clock(timeline.duration);
    play.textContent=playing?'Ⅱ':'▶';
    play.setAttribute('aria-label',playing?t('暂停'):t('播放'));
    schedule();
  }
  function schedule(){
    if(!open || !visible || doc.hidden || disposed || host.hidden || !win.requestAnimationFrame || raf)return;
    if(!playing && !dirty && (calm() || !renderer))return;
    raf=win.requestAnimationFrame(frame);
  }
  function frame(now) {
    raf=0;
    if(!open || !visible || doc.hidden || disposed || host.hidden)return;
    if(last && now-last<32){schedule();return;}
    const dt=last?Math.min(150,now-last):0;
    last=now; elapsed+=dt;
    if(playing){
      const next=(position??0)+dt;
      if(next>=timeline.duration){playing=false;position=null;}else position=next;
      project();
    }
    if(transition){
      const p=Math.min(1,(elapsed-transition.start)/420), f=p*p*(3-2*p);
      layout=transition.to.map((b,i)=>{
        const a=transition.from[i]||{...b,r:1};
        return {x:a.x+(b.x-a.x)*f,y:a.y+(b.y-a.y)*f,r:a.r+(b.r-a.r)*f};
      });
      place();if(p===1)transition=null;
    }
    if(renderer && width && height && (!calm()||dirty))renderer.draw(current,layout,focus,calm()?0:elapsed/1000,calm()?0:dt/1000);
    dirty=false;schedule();
  }
  function zoomTo(value){zoom=Math.min(1.21,Math.max(.7,value));reset.textContent=Math.round(zoom*100)+'%';resize();}
  host.addEventListener('click',e=>{
    const button=e.target.closest('button');if(!button)return;
    if(button.dataset.module){
      playing=false;project();
      inspect(button.dataset.module,current.find(n=>n.id===button.dataset.module)?.ids??[]);return;
    }
    if(button===play){
      if(position==null || position>=timeline.duration)position=0;
      playing=!playing;last=0;onReplay?.();project();
    }else if(button===reset)zoomTo(1);
    else if(button.dataset.zoom)zoomTo(zoom+Number(button.dataset.zoom));
  });
  slider.addEventListener('input',()=>{playing=false;position=slider.valueAsNumber;transition=null;onReplay?.();project();resize();});
  const hover=e=>{focus=e.target.closest('[data-module]')?.dataset.module||'';dirty=true;schedule();};
  surface.addEventListener('pointerover',hover);surface.addEventListener('focusin',hover);
  for(const name of ['pointerleave','focusout'])surface.addEventListener(name,()=>{focus='';dirty=true;schedule();});
  surface.addEventListener('wheel',e=>{
    if(!e.ctrlKey&&!e.metaKey&&surface.clientHeight<260)return;
    const next=zoom-e.deltaY*.002;
    if(!e.ctrlKey&&((zoom<=.7&&next<=zoom)||(zoom>=1.21&&next>=zoom)))return;
    e.preventDefault();zoomTo(next);
  },{passive:false});
  let pinch;
  const gap=([a,b])=>Math.hypot(a.clientX-b.clientX,a.clientY-b.clientY);
  surface.addEventListener('touchstart',e=>{if(e.touches.length===2)pinch=zoom/Math.max(1,gap(e.touches));},{passive:true});
  surface.addEventListener('touchmove',e=>{if(e.touches.length===2&&pinch){e.preventDefault();zoomTo(pinch*gap(e.touches));}},{passive:false});
  surface.addEventListener('touchend',()=>{pinch=null;});
  const refresh=()=>{last=0;dirty=true;schedule();};
  const io=win.IntersectionObserver&&new win.IntersectionObserver(([entry])=>{visible=entry.isIntersecting;refresh();});
  const ro=win.ResizeObserver&&new win.ResizeObserver(resize);
  ro?.observe(surface);io?.observe(host);
  doc.addEventListener('visibilitychange',refresh);reduced?.addEventListener?.('change',refresh);
  return {
    render(scene,stopMotion){
      const next=JSON.stringify([scene?.chatId,scene?.runId]);
      if(next!==key){key=next;playing=false;position=null;zoomTo(1);focus='';transition=null;signature='reset';}
      still=stopMotion;timeline=taskTimeline(scene,modules);
      if(!timeline.duration){playing=false;position=null;}
      host.querySelector('h2').textContent=scene?.query||t('任务空间');
      project();refresh();
      if(!pending&&open&&!host.hidden&&win.ResizeObserver&&win.requestAnimationFrame){
        pending=true;
        import('./taskTissue.js').then(({createTaskTissue})=>{
          if(disposed)return;
          renderer=createTaskTissue(surface);host.dataset.ready='true';resize();
        }).catch(()=>{host.dataset.ready='false';});
      }
    },
    open(value){open=value;playing=false;position=null;last=0;if(value)resize();else if(raf){win.cancelAnimationFrame(raf);raf=0;}},
    dispose(){disposed=true;if(raf)win.cancelAnimationFrame(raf);ro?.disconnect();io?.disconnect();renderer?.dispose();
      doc.removeEventListener('visibilitychange',refresh);reduced?.removeEventListener?.('change',refresh);}
  };
}
