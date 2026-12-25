// All coordinates use portrait height as the unit. Positive Z comes toward the reader.
const vertexCommon = `#version 300 es
precision highp float;
uniform vec2 viewport,center,tilt,look;
uniform float unit,dpr,time,level,breath,poseNo;
const float TAU=6.2831853;
mat2 turn(float a){float c=cos(a),s=sin(a);return mat2(c,s,-s,c);}
vec2 ndc(vec2 pixel){return (pixel / viewport*2.-1.)*vec2(1.,-1.);}
vec3 camera(vec3 v){
 v.xz=turn(-tilt.x)*v.xz; v.yz=turn(-tilt.y)*v.yz; return v;
}
vec4 project(vec3 v,float restZ){
 float w=1.-v.z*.193;
 vec2 xy=center+v.xy*unit*(1.-restZ*.193)/w;
 return vec4(ndc(xy)*w,-v.z*.5,w);
}
`;
// Sculpt a shallow volume from hand-placed cranium, cheek, nose, shoulder and lock landmarks.
const portraitVS =
  vertexCommon +
  `
in vec2 coord;
uniform float part,portraitType,aspect;
uniform vec4 fit;
out vec2 uv;
out vec3 pos;
out float loose;
float bump(vec2 p,vec2 radii){
 vec2 v=p/radii;
 return exp(-dot(v,v));
}
void main(){
 uv=coord;
 vec2 p=((uv-.5)*vec2(aspect,1.))*fit.xy+fit.zw;
 float z=0.;
 loose=0.;
 if(portraitType<.5){
   float side=sign(p.x);
   float head=bump(p-vec2(.014,-.195),vec2(.236,.318));
   float cheek=bump(p-vec2(.014,-.101),vec2(.176,.216));
   float nose=bump(p-vec2(.015,-.041),vec2(.029,.073));
   float chest=bump(p-vec2(0,.346),vec2(.39,.20));
   float shoulders=bump(vec2(abs(p.x)-.24,p.y-.298),vec2(.147,.139));
   float farHair=smoothstep(.07,.34,abs(p.x))*(1.-smoothstep(.04,.37,p.y));
   z=.168*head+.051*cheek+.021*nose+.066*chest+.044*shoulders-.081*farHair-.065;
   z+=.032*bump(p-vec2(.005,-.23),vec2(.117,.11));
   z+=.032*bump(p-vec2(.163,-.24),vec2(.052,.052));
   z+=.028*bump(p-vec2(.228,.244),vec2(.057,.044));
   loose=smoothstep(.184,.34,abs(p.x))*(1.-smoothstep(.107,.281,p.y));
   if(part>0.5){
     float tail=smoothstep(-.248,.407,p.y);
     float bend=sin(time*1.49-p.y*6.4+side*1.86)+.58*sin(time*2.418-p.y*7.6-side*.94);
     z+=tail*(side*.077+.027*bend);
     p.x+=tail*(.016*bend+.008*sin(time*.82)+.016*look.x);
     p.y+=tail*(.006*cos(time*1.29-p.y*4.+side)-.005*bend*side);
     loose=1.;
   }else{
     float free=smoothstep(.168,.318,abs(p.x))*smoothstep(-.29,.12,p.y)*(1.-smoothstep(.087,.427,p.y));
     float phase=time*1.32-p.y*5.65+side*.69;
     p.x+=free*(.009*sin(phase)+.0047*sin(phase*1.716+14.*p.x)+.006*look.x);
     p.y+=free*(.004*cos(phase)-.002*sin(phase*1.75));
   }
   float upper=1.-smoothstep(.044,.284,p.y);
   float inhale=breath*(.0055+.004*shoulders);
   p.y-=inhale*(1.-smoothstep(.285,.53,p.y));
   p.x+=upper*(.0043*sin(time*.788)+.0028*sin(time*1.57)+look.x*.005)+breath*.004*p.x;
   vec2 pivot=vec2(.012,.108);
   p=pivot+turn(upper*(.009*sin(time*.96-.4)+.011*look.x))*(p-pivot);
 } else if(portraitType<1.5){
   vec2 fc=poseNo>1.5?vec2(-.087,-.093):vec2(.01,-.103);
   float crown=bump(p-fc+vec2(.0,.105),vec2(.246,.275));
   float jaw=bump(p-fc-vec2(.0,.033),vec2(.158,.19));
   z=.155*crown+.05*jaw-.077*smoothstep(.159,.41,abs(p.x))+.052*bump(p-vec2(0,.32),vec2(.4,.178))-.04;
   z+=.018*bump(p-fc-vec2(poseNo>1.5?-.084:.0,.062),vec2(.034,.067));
   if(poseNo>.5&&poseNo<1.5)z+=.112*bump(p-vec2(-.055,.182),vec2(.096,.149));
   loose=smoothstep(.203,.375,abs(p.x))*(1.-smoothstep(.08,.30,p.y));
   p.y-=breath*.005*(1.-smoothstep(.28,.49,p.y));
 }else{
   // One plane and a single projective camera for the whole rigid accessory.
   z=.032;
   p.y-=breath*.003;
 }
 pos=camera(vec3(p,z));
 gl_Position=project(pos,z);
}`;
const portraitFS = `#version 300 es
precision highp float;
in vec2 uv;
in vec3 pos;
in float loose;
uniform sampler2D art;
uniform float time,part,portraitType,tier,blink,poseNo;
uniform vec4 jewelry;
uniform vec2 tilt,look;
uniform vec3 stars[3];
out vec4 result;
float gauss(vec2 v){return exp(-dot(v,v));}
float spot(vec2 p,vec2 c,vec2 r){return gauss((p-c)/r);}
vec3 pic(vec2 p){vec4 s=texture(art,p);return s.rgb/max(s.a,.003);}
float sq(float x){return x*x;}
void main(){
 vec4 col=texture(art,uv);
 if(col.a<.003)discard;
 vec3 raw=col.rgb/col.a;
 vec2 p=(uv-.5)*vec2(1.58139535,1.);
 float face=spot(p,vec2(.016,-.052),vec2(.153,.173));
 float sheen=0.;
 float feature=0.;
 if(portraitType<.5 && part<.5){
   vec2 pix=uv*vec2(1632.,1032.);
   // The iris stays under the eyelash arc. Blink covers it with the skin of the upper lid.
   if(pix.x>670. && pix.x<987. && pix.y>375. && pix.y<466.){
     float side=pix.x<825.?-1.:1.;
     vec2 c=side<0.?vec2(751.,422.):vec2(908.,421.);
     vec2 d=pix-c;
     float x=d.x*side;
     float u=clamp((x+40.)/86.,0.,1.);
     float sweep=sin(3.141593*u);
     float start=mix(12.,-12.,u);
     float hi=start-10.*sweep;
     float bottom=start+17.8*sweep;
     float h=d.y;
     float inside=smoothstep(hi+1.,hi+5.,h)*(1.-smoothstep(bottom-4.,bottom,h))*smoothstep(0.,.27,sweep);
     vec2 shift=vec2(3.22*look.x+sin(time*1.73)*.53,1.68*look.y+.5*cos(time*1.61));
     raw=mix(raw,pic(uv-shift/vec2(1632.,1032.)),inside);
     raw+=vec3(.93,.69,.38)*spot(d,shift+vec2(4.5,-2.),vec2(1.99,2.1))*inside*.61;
     if(blink>.001&&u>0.&&u<1.){
       float lid=mix(hi,bottom,blink);
       float cover=smoothstep(hi-13.,hi-5.,h)*(1.-smoothstep(lid,lid+1.5,h))*smoothstep(.0,.23,sweep);
       vec3 skin=mix(pic(vec2(pix.x,c.y+hi-15.)/vec2(1632.,1032.)),vec3(.95,.777,.716),.76);
       skin*=1.-.13*exp(-sq((lid-h)/6.));
       float lash=(1.-smoothstep(1.3,3.65,abs(h-lid)))*smoothstep(.0,.29,sweep);
       raw=mix(raw,skin,cover*smoothstep(.0,.23,blink));
       raw=mix(raw,vec3(.207,.108,.089),lash*smoothstep(.0,.16,blink));
     }
   }
   vec2 l=pix-vec2(988.,261.);
   vec2 b=pix-vec2(1050.,762.);
   float brooch=spot(b,vec2(0),vec2(46.,39.));
   float clip=spot(l,vec2(0),vec2(48.,39.));
   float angle=sin(time*1.26+.41)+tilt.x*6.;
   sheen=clip*exp(-sq((l.x-.4*l.y+angle*64.)/7.6))+brooch*exp(-sq((b.x+.38*b.y+72.*cos(time*1.17+tilt.x*3.))/8.2));
   feature=(clip+brooch);
 }
 if(portraitType>.5){
   vec2 l=uv-jewelry.xy, b=uv-jewelry.zw;
   vec2 r=vec2(.049,.036);
   float band=gauss(l/r),badge=gauss(b/r);
   sheen=band*exp(-sq((l.x-.45*l.y+.061*sin(time*1.422+tilt.x*8.))/.008))
          +badge*exp(-sq((b.x+.3*b.y+.056*cos(time*1.01+tilt.x*6.))/.007));
   feature=.91*(band+badge);
   if(portraitType<1.5&&poseNo<.5){
      vec2 iris=uv-(tier<.5?(uv.x<.52?vec2(.45,.387):vec2(.592,.385)):(uv.x<.535?vec2(.462,.387):vec2(.604,.387)));
      float sparkle=spot(iris,vec2(.003*look.x+.003,-.002+.001*look.y),vec2(.0018,.0018));
      raw+=vec3(1.,.91,.74)*sparkle*.83;
      raw+=vec3(.93,.69,.42)*spot(iris,vec2(.004*look.x,.008),vec2(.008,.004))*(.052+.035*sin(2.*time));
   }
 }
 float lightness=dot(raw,vec3(.24,.65,.11));
 vec3 base=raw;
 // Satin, gold and the skin have different highlight roll-off.
 float edge=1.-smoothstep(.15,.94,col.a);
 float hair=(1.-smoothstep(.06,.27,p.y))*(1.-.98*face);
 float gold=smoothstep(.095,.27,raw.r-raw.b)*(1.-smoothstep(.68,.98,raw.b));
 float line=p.x+.36*p.y+.055*sin(p.y*12.)+.25*sin(time*.77+tilt.x*5.)+.06;
 float wave=exp(-sq(line/.093))*hair;
 float highlight=.08*wave*smoothstep(.42,.93,lightness);
 vec3 n=normalize(cross(dFdx(pos),dFdy(pos)));if(n.z<0.) n=-n;
 float side=dot(n,normalize(vec3(-.73,-.6,.63)));
 float mult=.952+.084*side+.056*face-.056*smoothstep(.22,.47,abs(p.x));
 if(portraitType>1.5&&portraitType<2.5)mult=.99;
 base=(base-.43)*1.026+.43;
 if(portraitType<1.5)mult*=.959;
 base*=mult;
 base+=vec3(1.,.79,.52)*(highlight+.062*gold*(.3+.7*wave)+(.50*sheen+.08*feature)*gold);
 // A warm rim around the silhouette grows with the thinking level.
 base+=vec3(1.,.70,.32)*edge*(tier<1.5?0.:tier<2.5?.20:.42);
 vec3 env=vec3(0);
 // One star for medium, two for high, three for max. Low has none.
 int orbs=int(tier+.5);
 if(tier>.5){
   for(int i=0;i<orbs;i++){
     vec2 dist=pos.xy-stars[i].xy;
     vec3 ink=i==0?vec3(1.,.76,.33):i==1?vec3(1.,.32,.083):vec3(.52,.295,.98);
     env+=ink*exp(-dot(dist,dist)*9.)*(.7+.3*stars[i].z);
   }
 }
 base+=env*(.047+.13*edge+.028*gold)*(1.-face);
 for(int i=0;i<orbs;i++){
  vec3 q=stars[i];vec2 dv=pos.xy-q.xy/(1.-.193*q.z);
  if(q.z>0. && tier>.5)base*=1.-.18*exp(-dot(dv,dv)*218.)*smoothstep(.03,.23,q.z);
 }
 base+=vec3(.112,.069,.027)*max(edge*.67,loose*.21)*(1.+.4*sin(time*2.+p.y*22.));
 if(tier>1.5&&uv.y>.53){
    float travel=uv.y+.23*abs(uv.x-.53)-(.77+.26*sin(time*1.12+tilt.y*5.));
    base+=vec3(.42,.23,.068)*gold*gold*exp(-sq(travel/.021))*smoothstep(.53,.70,uv.y);
 }
 if(portraitType>1.5&&portraitType<2.5){
   float gleam=exp(-sq((uv.y+.17*uv.x-.55-.47*sin(time*.94))/.031));
   // Keep the moving specular band on the embroidery, away from cheeks and hands.
   float fabric=smoothstep(poseNo<.5?.32:poseNo<1.5?.432:.51,poseNo<.5?.38:poseNo<1.5?.548:.61,uv.y);
   float trim=smoothstep(.072,.17,abs(uv.x-.51));
   base+=vec3(1.,.76,.43)*gleam*gold*gold*.19*fabric*trim;
 }
 // Resolve only the lower portrait edge; do not smear silhouette into a halo.
 float a=col.a;
 if(portraitType<.5)a*=1.-smoothstep(.878,1.,uv.y);
 else if(portraitType<1.5){
   float tail=poseNo<.5?.993:poseNo>1.5?.932:(tier>1.5?.989:.95);
   a*=1.-smoothstep(tail-.119,tail,uv.y+.012*abs(uv.x-.5));
   a*=smoothstep(.025,.148,col.a);
   a*=smoothstep(.0,.011,min(uv.x,1.-uv.x))*smoothstep(0.,.009,uv.y);
 }
 else a*=1.-smoothstep(.42,.525,pos.y);
 result=vec4(clamp(base,0.,1.)*a,a);
}`;

const pointFS = `#version 300 es
precision highp float;
in vec4 ink;
in float flare;
out vec4 rgba;
void main(){
 vec2 xy=abs(gl_PointCoord-.5)*2.;
 float r=dot(xy,xy);
 float light=1.-smoothstep(.025,1.,r);
 if(flare>.5){
   light=1.54*exp(-r*56.)+.17*exp(-r*5.1);
   light+=.38*exp(-min(xy.x,xy.y)*20.)*(1.-smoothstep(.012,.97,r));
 }
 rgba=vec4(ink.rgb*ink.a*light,clamp(ink.a*light*.74,0.,.93));
}
`;
const orbVS =
  vertexCommon +
  `
in vec4 a,b;
out vec4 ink;
out float flare;
uniform float pass,radius;
uniform vec3 stars[3];
vec3 path(float t,int i){
 float x=radius*cos(t);
 return vec3(x,.037+.261*sin(t)+(i==2?.225:-.217)*x+.038*exp(-x*x*24.)*sin(t),.575*sin(t));
}
void main(){
 int i=int(b.x+.01);
 vec3 color=i==0?vec3(1.,.67,.255):i==1?vec3(1.,.34,.076):vec3(.586,.347,1.);
 vec3 white=i==0?vec3(1.,.92,.704):i==1?vec3(1.,.806,.53):vec3(.867,.784,1.);
 float kind=b.y;
 vec3 pt=stars[i];
 vec3 c=vec3(0.);
 float gain=1.;
 float size=a.w;
 float seed=b.z;
 float twist=b.w;
 float phase=time*.34906585-.11+float(i)*TAU/3.;
 flare=0.;
 if(kind<1.5){
   vec3 v=a.xyz;
   float len=length(v);
   v.xz=turn(time*(.57+twist*.16)+sin(time*.71+seed*6.)*.04)*v.xz;
   v.yz=turn(.3+sin(time*.6+float(i))*.23)*v.yz;
   v.xy=turn(float(i)*1.59-.56+sin(time*.4)*.17)*v.xy;
   v*=1.+.035*sin(time*1.7+float(i));
   pt+=v*mix(.046,.055,step(1.5,level));
   float fresnel=pow(1.-abs(v.z)*.81,2.);
   float lit=clamp(.33-.31*v.x-.39*v.y+.21*v.z+.09*fresnel,.03,1.);
   c=mix(color,white,smoothstep(.33,.92,lit)*.95);
   gain=(.31+lit*.88)*(.68+.32*sin(seed*472.+time*(2.1+twist)));
   gain+=.12*step(.9,len);
   if(kind>.5){gain*=.48;size*=.73;}
   flare=step(.992,seed);
   size*=1.+v.z*.29;
 }else if(kind<2.5){
   float age=fract(a.x+sin(seed*24.+time)*.003);
   float t=phase-age*(.77+.28*twist);
   pt=path(t,i);
   vec3 dust=vec3(sin(seed*62.+time),a.y,a.z);
   pt+=dust*(.004+.027*age);
   c=mix(color,white,.3+twist*.55);
   gain=(.056+.57*pow(1.-age,2.))*(.43+.46*sin(seed*130.+time*1.7));
 }else{
   float t=a.x;
   pt=path(t,i);
   pt.y+=a.y;
   pt.x+=a.z;
   c=mix(color,white,.38);
   gain=(.14+.12*pow(abs(cos(t-phase)),4.))*(.41+.59*twist);
 }
 pt=camera(pt);
 float front=smoothstep(-.035,.035,pt.z);
 float lum=mix(1.-front,front,pass);
 gl_Position=project(pt,0.);
 float depth=.88+pt.z*.32;
 float scale=clamp(unit/532.,.46,1.6);
 float q=size*scale*dpr*depth;
 gl_PointSize=max(1.,q*(1.+4.*flare));
 float tint=mix(.95,1.035,step(1.5,level))*clamp(unit/314.,.64,1.);
 if(kind<1.5)gain*=1.04;
 if(pass>.5){
    float nearChest=1.-smoothstep(.22,.44,abs(pt.x));
    gain*=1.-.31*nearChest;
    if(level>2.5)gain*=.36+.64*smoothstep(.035,.173,abs(pt.x));
 }
 if(pass>.5 && kind>1.5)gain*=.48;
 ink=vec4(c,lum*gain*min(1.,q*q)*depth*tint);
 if(float(i)>level-.5 || lum<.001 || (level<1.5 && seed<.36 && kind<2.5))gl_Position.x=5.;
}`;

const edgeVS =
  vertexCommon +
  `
in vec4 a,b;
uniform vec4 fit;
uniform float aspect;
out vec4 ink;
out float flare;
void main(){
 vec2 p=(a.xy-.5)*vec2(aspect,1.)*fit.xy+fit.zw;
 float phase=fract(time*(.311+.18*b.w)+b.x);
 float heat=smoothstep(.01,.19,phase)*(1.-smoothstep(.29,.96,phase));
 vec2 dir=vec2(cos(a.z),sin(a.z));
 vec2 lift=dir*(.003+phase*phase*b.z*.043)+vec2(sin(time*1.19+18.4*b.z)*.009,-.021)*phase;
 float maxMode=step(2.5,level);
 float z=mix(.038,.032,maxMode);
 // Keep the ceremonial silhouette and every attached spark on the same camera.
 p.y-=breath*mix(.005,.003,maxMode);
 vec3 v=camera(vec3(p+lift*a.w,z));
 gl_Position=project(v,z);
 float pulse=.65+.35*sin(time*2.84+p.y*16.+p.x*5.);
 float amount=mix(.29,.615,maxMode)*mix(.76,1.,a.w)*clamp(unit/475.,.38,1.2);
 if(level>2.5&&a.w<.5&&a.y<(poseNo<.5?.32:poseNo>1.5?.51:.57))amount=0.;
 if(level>2.5&&abs(a.x-.51)<.09&&poseNo<1.5)amount*=.22;
 if(level>2.5)amount*=1.-smoothstep(.42,.5,v.y);
 float star=step(.986,b.y);
 float d=clamp(unit/520.,.42,1.4)*(.75+1.57*b.y*b.y)*dpr;
 flare=star;gl_PointSize=max(1.,d*(1.+star*4.));
 vec3 metal=mix(vec3(1.,.357,.066),vec3(1.,.92,.649),b.w);
 ink=vec4(metal,heat*amount*(.41+pulse)*min(1.,d*d));
 if((level<2.5&&a.y<.56)||(level>2.5&&poseNo<.5&&a.y>.65))gl_Position.x=4.;
}
`;

// Gold flakes for the two upper levels. They leave the shoulders, the arms and the gold of the coat
// and the sword, drift up and out, and fade. The highest level has about twice as many as the one below.
const flakeVS =
  vertexCommon +
  `
in vec4 a,b;
uniform vec4 fit;
uniform float aspect;
out vec4 ink;
out float flare;
void main(){
 float highest=step(2.5,level);
 vec2 p=(a.xy-.5)*vec2(aspect,1.)*fit.xy+fit.zw;
 bool hidden=p.y>.47||b.w>mix(.5,1.,highest);
 float phase=fract(time*mix(.10,.17,a.z)+a.w);
 float side=p.x>=0.?1.:-1.;
 p.y-=phase*mix(.24,.60,b.x)*(.6+.4*phase);
 p.x+=side*phase*(.03+.10*b.y)+.022*sin(time*.9+a.w*41.+phase*4.)*phase;
 float glow=smoothstep(0.,.13,phase)*(1.-smoothstep(.45,1.,phase));
 glow*=(.62+.38*sin(time*(1.8+2.2*b.x)+a.w*63.))*mix(1.1,1.3,highest);
 // The face stays clear.
 vec2 face=(p-vec2(poseNo>1.5?-.06:.0,-.13))/vec2(.19,.23);
 glow*=1.-min(1.,1.25*exp(-dot(face,face)));
 vec3 metal=mix(vec3(1.,.80,.42),vec3(1.,.50,.12),smoothstep(.1,.9,phase)*.75+.25*b.y);
 p.y-=breath*.004;
 vec3 v=camera(vec3(p,.07+.09*b.y));
 gl_Position=project(v,0.);
 float scale=clamp(unit/520.,.5,1.4);
 float q=(1.9+2.5*b.z*b.z)*scale*dpr;
 flare=step(.93,b.z);
 gl_PointSize=max(1.,q*(1.+flare*3.6));
 ink=vec4(metal,glow*mix(.8,1.,scale)*min(1.,q));
 if(hidden||ink.a<.004||v.y>.5)gl_Position.x=5.;
}`;

export { portraitVS, portraitFS, pointFS, orbVS, edgeVS, flakeVS };
