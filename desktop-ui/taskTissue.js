// Shares the task-space renderer with the offline design. One optional WebGL
// surface per open workspace, with HTML controls independent of the renderer.
import * as T from 'three';
import { neuralCluster } from './warRoomCluster.js';
import { rng, setLook } from './warRoomParticles.js';
import { visualColor } from '../src/shared/visualTokens.js';

function point(ctx,x,y,r,ink) {
  ctx.fillStyle=ink;
  ctx.beginPath();ctx.arc(x,y,r,0,2*Math.PI);ctx.fill();
}
function canvas(surface,cls){
  const el=surface.ownerDocument.createElement('canvas');
  el.className=cls;surface.prepend(el);return el;
}
function sky(ctx,w,h){
  const rand=rng(1357);
  for(let i=0;i<Math.min(w*11,9600);i++){
    const u=rand(),y=i%12?h*(.68-.5*u+.08*Math.sin(u*6)+(rand()+rand()+rand()-1.5)*(.16+.33*rand())):rand()*h;
    const s=.26+rand()**4*.78;
    ctx.globalAlpha=.46*rand()**2;ctx.fillStyle=visual[i%3];
    ctx.fillRect(u*w,y,s,s);
  }
  ctx.globalAlpha=1;
}
const colors=['execution-files','execution-compute','execution-create'];
const visual=colors.map(visualColor), visualColorCore=visualColor('orbit-star-core');
function trails(ctx,points,nodes,t,w,h){
  ctx.clearRect(0,0,w,h);ctx.globalCompositeOperation='lighter';
  const rand=rng(7001);
  points.forEach(({x,y,r},i)=>{
    const node=nodes[i];
    if(!i)return;
    const prev=points[i-1],gradient=ctx.createLinearGradient(prev.x,prev.y,x,y);
    gradient.addColorStop(0,nodes[i-1].color);
    gradient.addColorStop(.48,nodes[i-1].color);
    gradient.addColorStop(.52,node.color);
    gradient.addColorStop(1,node.color);
    for(let j=0;j<14;j++){
      const a=prev.x+(rand()-.5)*prev.r,b=prev.y+(rand()-.5)*prev.r;
      const c=x+(rand()-.5)*r,d=y+(rand()-.5)*r;
      const k=Math.min(w/750,1),u=(a+c)/2+(rand()-.5)*40*k;
      const f=b+((rand()-.5)*56+8*Math.sin(t*.45+j))*k,g=d+(rand()-.5)*63*k;
      ctx.beginPath();ctx.moveTo(a,b);ctx.bezierCurveTo(u,f,u,g,c,d);
      ctx.strokeStyle=gradient;ctx.globalAlpha=j%4?.32:.65;ctx.lineWidth=j%4?.64:1;ctx.stroke();ctx.globalAlpha=1;
      if(j%4===1){
        const p=(j*.243+i*.076+t*(node.active?.39:.065))%1,q=1-p;
        const sx=a*q**3+3*u*q*p+c*p**3,sy=b*q**3+3*q*q*p*f+3*q*p*p*g+d*p**3;
        const signal=p<.5?nodes[i-1].color:node.color;
        point(ctx,sx,sy,node.active?1.65:1.2,signal);
        point(ctx,sx,sy,.54,visualColorCore);
      }
    }
  });
}
export function createTaskTissue(surface){
  const gpu=new T.WebGLRenderer({antialias:true,alpha:true,powerPreference:'low-power'});
  const world=new T.Scene(),camera=new T.PerspectiveCamera(45,1,1,1500),distance=480;
  camera.position.z=distance;
  const sprite=document.createElement('canvas');sprite.width=sprite.height=48;
  point(sprite.getContext('2d'),24,24,9,'white');
  const map=new T.CanvasTexture(sprite);
  const layers=canvas(surface,'map-signals'),dust=canvas(surface,'map-dust');
  surface.insertBefore(gpu.domElement,layers.nextSibling);
  const dpr=Math.min(2,window.devicePixelRatio||1);
  gpu.setPixelRatio(dpr);
  let width=0,height=0;
  const clusters=new Map();
  function add(id){
    const color=visualColor('execution-'+id);
    setLook({size:width<600?.98:1.26,light:.98});
    const seed={files:405,compute:2801,create:181,tools:50,search:924}[id];
    const cluster=neuralCluster({color,seed,nodes:width<600?282:493,dust:width<600?1500:3980,ganglia:10,sprite:map});
    world.add(cluster.group);
    const entry={cluster,color,beat:-1};
    clusters.set(id,entry);return entry;
  }
  return {
    resize(w,h){
      if(w===width&&h===height)return;
      width=w;height=h;gpu.setSize(w,h,false);camera.aspect=w/h;
      camera.fov=Math.atan(h/2/distance)*360/Math.PI;camera.updateProjectionMatrix();
      for(const el of [layers,dust]){
        el.width=w*dpr;el.height=h*dpr;el.getContext('2d').scale(dpr,dpr);
      }
      sky(dust.getContext('2d'),w,h);
    },
    draw(nodes,points,focus,t,dt){
      clusters.forEach(c=>c.cluster.group.visible=false);
      const data=nodes.map(({id,active})=>({...(clusters.get(id)||add(id)),active}));
      trails(layers.getContext('2d'),points,data,t,width,height);
      points.forEach(({x,y,r},i)=>{
        const {id,active}=nodes[i],entry=clusters.get(id),a=entry.cluster;
        const hi=id===focus,fade=focus&&!hi,angle=t*.084+4*i;
        const z=12*Math.sin(angle*2)+(active?17:0),ratio=(distance-z)/distance;
        a.group.visible=true;a.group.position.set((x-width/2)*ratio,(height/2-y)*ratio,z);
        a.group.rotation.set(.24*Math.cos(angle*1.4)+.15,angle,.2*Math.sin(t*.13+i*3)+.23);
        a.group.scale.setScalar(r*ratio/83*(hi?1.055:1));
        const beat=Math.floor(t*2.8);
        if(entry.beat!==beat){entry.beat=beat;a.flare((beat*53+i*79)%a.positions.length,active?1.5:.62);}
        const activity=fade?.04:hi?.94:active?.71:.27;
        a.update(dt,activity);
        for(const mat of a.materials){
          mat.uniforms.uTime.value=t;mat.uniforms.uPixel.value=dpr*(width<600?.81:1.19)*(fade?.62:1);
          mat.uniforms.uActivity.value=activity;
        }
      });
      gpu.render(world,camera);
    },
    dispose(){
      world.traverse(obj=>{obj.geometry?.dispose();obj.material?.dispose();});
      map.dispose();gpu.dispose();gpu.domElement.remove();dust.remove();layers.remove();
    }
  };
}
