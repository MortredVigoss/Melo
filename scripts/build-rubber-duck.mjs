// Project-owned built-in skin. No API calls; the checked-in sheet is generated with imagegen.
import { chromium } from 'playwright-core';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, 'assets/pets/rubber-duck/sprite-sheet.png');
const assetRoot = join(root, 'android/app/src/main/assets/pet');
const work = join(root, '.tmp/rubber-duck-20261031/render');
const ffmpeg = process.env.FFMPEG_BIN || 'ffmpeg';
const chrome = process.env.MELO_TEST_CHROME || undefined;
const sheet = await readFile(source);
const hash = value => createHash('sha256').update(value).digest('hex');
const sourceHash = hash(sheet);
function encoderPath(path) {
 if(process.platform !== 'win32' && ffmpeg.endsWith('.exe')) {
  const converted=spawnSync('wslpath',['-w',path],{encoding:'utf8'});
  if(converted.status!==0)throw new Error(converted.stderr);
  return converted.stdout.trim();
 }
 return path;
}
const definition = [ ['idle',4], ['listen',2], ['think',2.5], ['speak',2], ['done',1.75], ['fail',2], ['drag',1.5], ['click',1.25] ];
const animations = {
  idle:['duck.idle'],turn:['duck.listen'],drag:['duck.drag'],clicks:['duck.click'],
  categories:[{id:'duck-fidgets',weight:1,actions:['duck.click']}],
  events:{workStatus:['duck.think','duck.think','duck.think','duck.listen','duck.done','duck.fail'],whisper:['duck.speak','duck.speak','duck.speak']}
};
await mkdir(work,{recursive:true}); await mkdir(join(assetRoot,'builtin/duck'),{recursive:true});
const browser = await chromium.launch({executablePath:chrome,headless:true,args:['--no-sandbox']});
try {
 const page = await browser.newPage();
 await page.setContent('<canvas id="stage" width="480" height="270"></canvas>');
 await page.evaluate(async data => {
  const image=new Image(); image.src=data; await image.decode();
  const poses=[];
  // A generic alpha-island cleanup excludes disconnected matting speckles. Keep
  // the largest connected foreground and a two-pixel antialiased perimeter.
  for(let cell=0;cell<9;cell++) {
   const c=document.createElement('canvas');c.width=Math.floor(image.width/3);c.height=Math.floor(image.height/3);
   const ctx=c.getContext('2d',{willReadFrequently:true});ctx.drawImage(image,(cell%3)*image.width/3,Math.floor(cell/3)*image.height/3,image.width/3,image.height/3,0,0,c.width,c.height);
   const pixels=ctx.getImageData(0,0,c.width,c.height),w=c.width,h=c.height,n=w*h,seen=new Uint8Array(n),queue=new Int32Array(n);let largest=[];
   for(let start=0;start<n;start++) {
    if(seen[start]||pixels.data[start*4+3]<96)continue;
    let count=0,head=0;queue[count++]=start;seen[start]=1;
    while(head<count) { const i=queue[head++],x=i%w,y=Math.floor(i/w);
     for(const k of [x>0?i-1:-1,x<w-1?i+1:-1,y>0?i-w:-1,y<h-1?i+w:-1])if(k>=0&&!seen[k]&&pixels.data[k*4+3]>=96){seen[k]=1;queue[count++]=k;}
    }
    if(count>largest.length)largest=Array.from(queue.subarray(0,count));
   }
   if(largest.length<n*.15)throw new Error('Incomplete duck pose '+cell);
   const keep=new Uint8Array(n);
   for(const i of largest)for(let dy=-2;dy<=2;dy++)for(let dx=-2;dx<=2;dx++){const x=i%w+dx,y=Math.floor(i/w)+dy;if(x>=0&&x<w&&y>=0&&y<h)keep[y*w+x]=1;}
   let x0=w,y0=h,x1=0,y1=0;
   for(let i=0;i<n;i++){
    if(!keep[i])pixels.data[i*4+3]=0;
    if(pixels.data[i*4+3]>=96){const x=i%w,y=Math.floor(i/w);x0=Math.min(x0,x);x1=Math.max(x1,x);y0=Math.min(y0,y);y1=Math.max(y1,y);}
   }
   ctx.putImageData(pixels,0,0);poses.push({c,x:x0,y:y0,w:x1-x0+1,h:y1-y0+1});
  }
  window.duckPoses=poses;
 },'data:image/png;base64,'+sheet.toString('base64'));
 const clips={};
 for(const [name,duration] of definition) {
  const dir=join(work,name);await mkdir(dir,{recursive:true}); const count=Math.round(duration*24);
  let box={x:480,y:270,right:0,bottom:0};
  for(let frame=0;frame<count;frame++) {
   const result=await page.evaluate(({name,frame,count})=>{
    const canvas=document.getElementById('stage'),ctx=canvas.getContext('2d',{willReadFrequently:true});ctx.clearRect(0,0,480,270);
    const t=frame/24,p=frame/count,wave=Math.sin(p*Math.PI*2);
    let pose=0,angle=.012*wave,dy=1.5*wave,sx=1,sy=1;
    if(name==='idle') {const b=t%4;pose=b>2.7&&b<2.95?(b>2.76&&b<2.88?2:1):0;sy=1+.007*wave;}
    if(name==='listen'){pose=3;angle=.025*wave;}
    if(name==='think'){pose=4;dy=2*wave;}
    if(name==='speak'){pose=frame%8<5?5:0;angle=.008*wave;dy=wave;}
    if(name==='done'||name==='click'){pose=p>.12&&p<.88?6:0;const jump=Math.sin(p*Math.PI)**2;dy=-14*jump;sy=1+.025*jump;sx=1-.02*jump;}
    if(name==='fail'){pose=7;dy=2*(1-Math.cos(p*Math.PI*2));angle=.018*wave;}
    if(name==='drag'){pose=8;angle=.055*wave;dy=3*wave;}
    const a=window.duckPoses[pose],height=222,width=height*a.w/a.h;
    ctx.save();ctx.translate(240,246+dy);ctx.rotate(angle);ctx.scale(sx,sy);ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality='high';ctx.drawImage(a.c,a.x-2,a.y-2,a.w+4,a.h+4,-width/2,-height,width,height);ctx.restore();
    const data=ctx.getImageData(0,0,480,270).data;let x0=480,y0=270,x1=0,y1=0;
    for(let y=0;y<270;y++)for(let x=0;x<480;x++)if(data[(y*480+x)*4+3]>8){x0=Math.min(x0,x);y0=Math.min(y0,y);x1=Math.max(x1,x);y1=Math.max(y1,y);}
    return {png:canvas.toDataURL('image/png').split(',')[1],x:x0,y:y0,right:x1+1,bottom:y1+1};
   },{name,frame,count});
   await writeFile(join(dir,String(frame).padStart(4,'0')+'.png'),Buffer.from(result.png,'base64'));
   box.x=Math.min(box.x,result.x);box.y=Math.min(box.y,result.y);box.right=Math.max(box.right,result.right);box.bottom=Math.max(box.bottom,result.bottom);
  }
  const relative=`builtin/duck/${name}.webm`,file=join(assetRoot,relative);
  const encode=spawnSync(ffmpeg,['-hide_banner','-loglevel','error','-framerate','24','-i',encoderPath(join(dir,'%04d.png')),'-c:v','libvpx-vp9','-pix_fmt','yuva420p','-b:v','0','-crf','29','-auto-alt-ref','0','-threads','2','-y',encoderPath(file)],{encoding:'utf8'});
  if(encode.error)throw encode.error;
  if(encode.status!==0)throw new Error(encode.stderr);
  const bytes=await readFile(file);
  clips['duck.'+name]={file:relative,sha256:hash(bytes),bytes:bytes.length,duration,fps:24,box:{x:box.x,y:box.y,w:box.right-box.x,h:box.bottom-box.y,measured:true},sourceSha256:sourceHash};
  console.log(name,bytes.length,JSON.stringify(clips['duck.'+name].box));
 }
 const catalogPath=join(assetRoot,'catalog.json');const catalog=JSON.parse(await readFile(catalogPath,'utf8'));
 catalog.skins.duck={id:'duck',name:'小黄鸭',sourceRevision:'rubber-duck-v1-'+sourceHash.slice(0,12),source:'assets/pets/rubber-duck/sprite-sheet.png',license:'Project-generated artwork; reference supplied by user',clipCount:Object.keys(clips).length,totalBytes:Object.values(clips).reduce((n,c)=>n+c.bytes,0),animations,clips};
 // The existing release still supplies unchanged private winter/fish media.
 // New tiny public built-in clips are checked in and need no release download.
 await writeFile(catalogPath,JSON.stringify(catalog,null,1)+'\n');
 console.log('duck total bytes',catalog.skins.duck.totalBytes);
} finally {await browser.close();}
