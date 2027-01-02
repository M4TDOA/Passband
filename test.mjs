import * as E from './ui/engine.js'; import fs from 'fs'; import assert from 'assert';
const T=['PK','LSC','HSC','HPQ','LPQ','NO']; let worst=0,n=0;
if (fs.existsSync('/tmp/bq/ref.txt')) for(const l of fs.readFileSync('/tmp/bq/ref.txt','utf8').trim().split('\n')){const [t,f,g,q,a,r]=l.split(' ').map(Number);if(!Number.isFinite(r)||r<-80)continue;worst=Math.max(worst,Math.abs(E.gainAt(E.coef({t:T[t],f,g,q}),a)-r));n++}
console.log('vs Equalizer APO BiQuad:',n,'points, worst',worst.toExponential(2),'dB'); assert(!n || worst<0.01);
const G='{b39fc22d-4c5d-4e65-8276-db7f999d2d06}';
for(const p of E.PRESETS){const d={...E.newDevice(),bands:p.bands};const r=E.resolve(d);assert(r.over<=0.001,p.id);}
let d=E.newDevice(); d.width=200; d.bands=[E.cleanBand({f:1250,g:12}),E.cleanBand({f:12.5e3,g:-3,ch:'L'})]; d.bal=50; d.swap=true; d.delayR=3; d.amp=30; d.sub=24;
const safe=E.configText({[G]:d}), live=E.configText({[G]:d},G);
console.log(live); assert(!/Fc \d+\.\d{3} /.test(live)); assert(E.resolve(d).over<=0.001);
assert(+safe.match(/Preamp: (\S+)/)[1]<0 && +live.match(/Preamp: (\S+)/)[1]===30); assert(!/60 Hz/.test(safe));
const evil=E.cleanDevice({amp:900,pre:1e9,bands:[{g:500,f:-1,q:0},null],tone:{bass:99},on:'x'}); assert(evil.amp<=30&&evil.pre<=6&&evil.bands[0].g===30&&evil.tone.bass===10);
assert.equal(E.deviceText('all',E.newDevice()),'');
const p=E.parseText('Preamp: -6.2 dB\nFilter 1: ON LSC Fc 105 Hz Gain 5.5 dB Q 0.70\nFilter 2: ON PK Fc 1.250 Hz Gain -2,5 dB Q 1.41\nFilter 3: OFF PK Fc 10 Hz\nFilter: ON PEQ Fc 100 Hz Gain 1 dB BW Oct 1\nGraphicEQ: 20 1; 30 2\n');
assert.deepEqual([p.bands.length,p.pre,p.skipped,p.bands[1].f,p.bands[1].g],[3,-6.2,1,1250,-2.5]); assert(Math.abs(p.bands[2].q-1.414)<.01);
const rt=E.parseText(E.PRESETS[4].bands.map(E.filterLine).join('\n')); assert.deepEqual(rt.bands,E.PRESETS[4].bands);
console.log('all good');
import * as M from './ui/mic.js'; import * as P from './ui/setup.js';
import * as R from './ui/route.js';
{ // parameter order must match the C header
  const names=fs.readFileSync('mic/shared.h','utf8').match(/enum \{ (P_ON[\s\S]*?) \};/)[1].split(',').map(s=>s.trim());
  const m={...M.newMic(),on:true,slot:2,gain:1,lowcut:2,nr:30,gate:true,gateT:-5,gateR:6,deess:true,deessA:80,comp:true,compT:-10,compR:11,compA:12,compRel:130,out:14,ceil:-1.5,bands:[E.cleanBand({t:'HSC',f:5000,g:3,q:2})]};
  const N=6, idx=n=>{const k=names.findIndex(x=>x.split('=')[0].trim()===n); let v=0; for(let q=0;q<=k;q++){const e=names[q].split('=')[1]?.trim(); if(e){const [b]=e.split('+');v=idx(b.trim())+N}else if(q)v++;} return v;};
  const f={send:[0,.5,0,0,0,2],duck:[0,15,0,0,0,0],mono:[0,0,0,0,0,1]}; const p=M.params(m,{feed:f}), at=n=>p[idx(n)];
  assert.equal(p.length,96); assert.deepEqual(['P_ON','P_INGAIN','P_LOWCUT','P_NR','P_GATE','P_GATE_T','P_GATE_R','P_DEESS','P_DEESS_A','P_COMP','P_COMP_T','P_COMP_R','P_COMP_A','P_COMP_REL','P_OUTGAIN','P_CEIL','P_SEND0','P_MUTE','P_BANDS'].map(at),[1,1,2,.3,1,-5,6,1,.8,1,-10,11,12,130,14,-1.5,0,0,1]);
  assert.deepEqual([p[idx('P_SEND0')+5],p[idx('P_DUCK0')+1],p[idx('P_MONO0')+5]],[2,15,1]); const q=R.busParams(f); assert.deepEqual([q[idx('P_SEND0')+5],q[idx('P_DUCK0')+1],q[idx('P_MONO0')+5],q[idx('P_CEIL')]],[2,15,1,-1]);
  assert.deepEqual(p.slice(idx('P_BAND0'),idx('P_BAND0')+5),[2,5000,3,2,1]); assert.equal(M.params(m,{bypass:true})[0],0);
  m.fx=[M.cleanFx({path:'C:\\VST\\a b.dll',name:'A',params:[['Mix"x','1'],['Mix','0.5']]}),M.cleanFx({path:'C:\\c.dll',chunk:'QUJD'}),M.cleanFx({path:'C:\\evil".dll'}),M.cleanFx({path:'C:\\x.vst3'})].filter(Boolean);
  const t=M.micText(G,m,'C:\\E\\p.dll',{channels:1}); console.log(t);
  assert.equal(m.fx.length,2); assert(t.indexOf('Stage 0')<t.indexOf('a b.dll" "Mix" 0.5')&&t.indexOf('ChunkData "QUJD"')<t.indexOf('Stage 1')); assert(!M.micText(G,m,'C:\\E\\p.dll',{plain:true}).includes('QUJD')); assert.equal(M.micText(G,{...m,on:false},'C:\\E\\p.dll'),'');
  const e=M.cleanMic({gain:1e9,nr:NaN,bands:[null],fx:[7],slot:99}); assert(e.gain===36&&e.nr===0&&e.slot===null&&!e.fx.length);
  for(const x of M.PRESETS){const c=M.cleanMic({...M.newMic(),...M.preset(x.id)});assert.deepEqual(M.cleanMic(c),c);}
  console.log('mic settings good');
}
{ // routing: what is allowed, and every kind of circle that must be refused
  const now={out:'X',in:'M'}, D=(src,bus=['default','Y',''],mic='M')=>{const d=R.newDesk(); src.forEach(([kind,id,...to],i)=>{d.src[i]={...d.src[i],kind,id,to:[0,1,2,3].map(b=>to.includes(b))}}); bus.forEach((id,i)=>d.bus[i].id=id); d.mic.id=mic; return d;}, A=(...a)=>R.allowed(D(...a),now);
  assert.deepEqual(A([['in','L',0,1,3]])[0],['on','on','off','on']);
  assert.equal(A([['out','X',0]])[0][0],'loop'); assert.equal(A([['out','default',0]])[0][0],'loop'); assert.deepEqual(A([['out','default',1,3]])[0],['off','on','off','on']);
  assert.equal(A([['in','M',3]])[0][3],'loop'); assert.equal(A([['in','default',3]])[0][3],'loop');
  let r=A([['in','M',0],['out','X',3]]); assert.deepEqual([r[0][0],r[1][3]],['on','loop']);           // hear myself + desktop into the same mic
  r=A([['out','X',1],['out','Y',0]]); assert.deepEqual([r[0][1],r[1][0]],['on','loop']);
  r=A([['out','X',1],['out','Y',2],['out','Z',0]],['X','Y','Z']); assert.equal(r[2][0],'loop');        // three-way circle
  assert.equal(A([['except','d.exe',0]])[0][0],'loop'); assert.equal(A([['except','d.exe',3]])[0][3],'on'); r=A([['in','M',0],['except','d.exe',3]]); assert.equal(r[1][3],'loop');
  assert.deepEqual(A([['app','s.exe',0,1,3]])[0],['on','on','off','on']);
  const d=D([['in','L',0,3],['app','s.exe',0]]); d.src[0].gain=-6; d.bus[0].gain=-6; let ok=R.allowed(d,now); assert(Math.abs(R.sends(d,0,ok).send[0]-10**(-12/20))<1e-9); d.src[1].solo=true; assert.deepEqual(R.sends(d,0,ok).send.slice(0,2),[0,10**(-6/20)]); d.src[1].gain=-60; assert.equal(R.sends(d,0,ok).send[1],0);
  const m=R.cleanDesk({mic:'{q}',src:[{on:true,kind:'except',id:'discord.exe',vol:60,duck:50}]}); assert.deepEqual([m.mic.id,m.src[0].to[3],m.src[0].gain,m.src[0].duck],['{q}',true,-9,50]); assert.deepEqual(R.cleanDesk(m),m);
  const bad=R.cleanDesk({bus:[{gain:1e9}],src:[{kind:'zz'},{kind:'in',gain:NaN,to:'x'}],mic:{},scenes:[1,{desk:{bus:[],src:[]}}]}); assert(bad.bus[0].gain===12&&bad.src[1].gain===0&&bad.scenes.length===1);
  console.log('routing good');
}
{ // simple mixer rows
  const now={out:'X',in:'M'}; let d=R.newDesk(); d.mic.id='M'; const app={kind:'app',id:'s.exe'}, all={kind:'all',id:''}, line={kind:'in',id:'L'}, go=(k,p,on=true,e)=>{const r=R.place(d,k,p,on,now,e); if(r.desk)d=r.desk; return r.error;};
  assert.equal(go(app,'mic'),undefined); assert.equal(go(app,'Y'),undefined); assert.deepEqual(R.where(d,app,now),{i:0,mic:true,outs:['Y']}); assert.deepEqual(d.bus.map(b=>b.id),['Y','','']);
  assert.equal(go(line,'X'),undefined); assert.deepEqual(d.bus.map(b=>b.id),['Y','default','']); assert.equal(go({kind:'in',id:'M'},'mic'),'loop');
  assert.equal(go(all,'X'),'loop'); assert.equal(go(all,'mic',true,{kind:'except',id:'discord.exe'}),undefined); assert.equal(d.src[2].kind,'except'); assert.equal(go({kind:'in',id:'M'},'X'),'loop');
  assert.equal(go(app,'mic',false),undefined); assert.deepEqual(R.where(d,app,now).outs,['Y']); go(app,'Y',false); assert.equal(R.match(d,app,now),-1); assert.equal(d.src[0].kind,'off');
  const before=JSON.stringify(d); R.place(d,app,'Z',true,now); assert.equal(JSON.stringify(d),before);
  for(const x of 'abcdef')go({kind:'app',id:x},'mic'); assert.equal(go({kind:'app',id:'z'},'mic'),'full'); go(all,'mic',false); go({kind:'app',id:'a'},'P'); assert.equal(go({kind:'app',id:'b'},'Q'),undefined); assert.equal(go({kind:'app',id:'c'},'W'),'outputs');
  for(const p of [0,5,50,100,150,200])assert(Math.abs(R.toPct(R.toDb(p))-p)<=2,p); console.log('simple mixer good');
}
{ // the volume normalizer's place in the engine's text
  const now={out:'X',in:'M'}, d=R.newDesk(); d.mic.id='M'; d.src[0]={...d.src[0],kind:'app',id:'s.exe',even:true,mono:true,to:[false,false,false,true]}; assert.deepEqual(R.cleanDesk(d),d);
  assert.equal(R.sends(d,R.MIC,R.allowed(d,now)).mono[0],3); assert.equal(M.params({...M.newMic(),on:true,auto:true})[0],2); assert.equal(M.params({...M.newMic(),auto:true})[0],0);
  const e={...E.newDevice(),even:2,pre:-3}, dll='C:\\E\\p.dll', txt=E.deviceText(G,e,false,48000,{dll}); assert(txt.indexOf('Stage 2 Mono 0 Level 2')>0&&txt.indexOf('Stage 2')<txt.indexOf('Preamp'));
  assert(!E.deviceText(G,e).includes('VST')&&!E.deviceText(G,e,false,48000,{dll,channels:8}).includes('VST')&&!E.deviceText(G,{...e,even:0},false,48000,{dll}).includes('VST')); assert.equal(E.cleanDevice({even:7}).even,0);
  const mk=(k,id)=>{const q=R.newDesk(); q.mic.id='M'; q.src[0]={...q.src[0],kind:k,id,to:[k==='in',false,false,k!=='in']}; q.bus[0].id='default'; return R.monitorBlock(q,R.allowed(q,now),'M',now)}; assert.deepEqual([mk('app','s.exe'),mk('out','default'),mk('out','X'),mk('out','Y'),mk('except','d.exe'),mk('in','M'),mk('in','Z')],['','loop','loop','','loop','twice','']); assert.equal(R.monitorBlock(R.newDesk(),R.allowed(R.newDesk(),now),'M',now),'');
  const on={state:'on',peak:0}, st={peak:.3,vol:1,mute:false}; assert.deepEqual([R.appSilence(null,on,5),R.appSilence(st,{state:'on',peak:.2},9),R.appSilence(st,on,3),R.appSilence({...st,peak:0},on,20)],[['',0],['',0],['',4],['',0]]); assert(R.appSilence(st,on,12)[0].includes('Playing')&&R.appSilence({...st,mute:true},on,0)[0].includes('Muted'));
  const mm=Array(32).fill(0); mm[1]=.4; mm[8]=.9; mm[11]=.7; assert.deepEqual(M.levels(mm,{live:true,muted:false}),{voice:.4,added:.7}); assert.deepEqual(M.levels(mm,{live:true,muted:true}),{voice:0,added:.7}); assert.deepEqual(M.levels(mm,{live:false}),{voice:0,added:0}); assert.deepEqual(M.levels([],{live:true}),{voice:0,added:0});
  console.log('volume normalizer good');
}
{ // groups, scenes, loudness and controls
  const g=P.cleanGroups([{id:'a',name:' Music ',vol:.5,apps:{'s.exe':{vol:.8},'t.exe':{vol:9,mute:1}}},{id:'b',apps:{'s.exe':{}}},{id:'b'},{id:'Bad!'},null]); assert.deepEqual(g.map(x=>[x.id,x.name,Object.keys(x.apps)]),[['a','Music',['s.exe','t.exe']],['b','Group',[]]]);
  assert.deepEqual(P.heard(g[0],'s.exe'),{vol:.4,mute:false}); assert.deepEqual(P.heard(g[0],'t.exe'),{vol:.5,mute:true});
  assert(P.join(g,'b','s.exe',{vol:.4,mute:false})&&!g[0].apps['s.exe']&&P.heard(g[1],'s.exe').vol===.4); P.join(g,'a','s.exe',{vol:.4,mute:false}); assert.equal(P.heard(g[0],'s.exe').vol,.4); assert(!P.join(g,'zz','q',null)&&P.groupOf(g,'s.exe')===g[0]&&!P.groupOf(g,'toString'));
  assert(!P.adopt(g[0],'s.exe',{vol:.405,mute:false})&&P.adopt(g[0],'s.exe',{vol:.25,mute:true})&&g[0].apps['s.exe'].vol===.5&&g[0].apps['s.exe'].mute); g[0].mute=true; assert(!P.adopt(g[0],'s.exe',{vol:.25,mute:true}));
  assert.deepEqual(P.arrivals([['a',1],['b',1]],[['b',2],['c',1]]),{opened:['c'],more:['b','c'],closed:['a']}); assert.deepEqual(P.arrivals(null,[['a',1]]).opened,['a']);
  const d=E.newDevice(); d.amp=20; d.sub=9; d.bands=[E.cleanBand({t:'PK',f:100,g:28,q:1})]; d.last={amp:9}; const mic={...M.newMic(),slot:2,on:true};
  const s=P.cleanScenes([{id:'x1',name:'Say "hi"',parts:{eq:{G:d},mic:{M:mic},route:R.newDesk(),vol:{groups:{a:{vol:.2,apps:{'s.exe':{vol:.9}}}},apps:{'q.exe':{vol:5}}},dev:{out:'X',in:4}},auto:{app:'game.exe'}},{id:'x1',parts:{dev:{}}},{parts:{}},7]);
  assert.equal(s.length,2); assert.equal(s[0].name,'Say hi'); const e=s[0].parts.eq.G; assert(e.amp===0&&e.sub===0&&e.bands[0].g===15&&!e.last,'no danger gain in scenes'); assert.equal(s[0].parts.mic.M.slot,null); assert(!('scenes' in s[0].parts.route)&&s[0].auto.back&&s[1].id!=='x1'); assert.deepEqual(s[0].parts.dev,{out:'X'}); assert.equal(s[0].parts.vol.apps['q.exe'].vol,1);
  assert.deepEqual(P.cleanScenes(JSON.parse(JSON.stringify(s))),s); const old=P.cleanScenes(undefined,[{name:'Gaming',desk:R.newDesk()}]); assert(old[0].name==='Gaming'&&Object.keys(old[0].parts).join()==='route'); assert.equal(P.findScene(s,' say HI ').id,'x1');
  const h=P.cleanGroups([{id:'a',apps:{'s.exe':{},'n.exe':{}}},{id:'c'}]); P.recallGroups(h,s[0].parts.vol.groups); assert(h[0].vol===.2&&h[0].apps['s.exe'].vol===.9&&h[0].apps['n.exe'].vol===1&&h[1].vol===1); P.recallGroups(h,undefined);
  assert.deepEqual([P.verdict(null,-14)[1],P.verdict(-14.9,-14)[1],P.verdict(-20,-14)[0],P.verdict(-9,-14)[1]],['','good','6.0 LU too quiet. Raise the level by 6.0 dB.','high']);
  assert.deepEqual(P.cleanBinds({'scene:a':'ctrl+alt+f1','evil':'f1','gup:a':'x y',outvol:'f3'},P.KEYS),{'scene:a':'ctrl+alt+f1',outvol:'f3'}); assert.deepEqual(P.cleanBinds({outvol:'cc:0:21',micmute:'cc:0'},P.CONTROL),{outvol:'cc:0:21'}); assert.deepEqual(P.prune({'gup:a':'f1','scene:z':'f2',outvol:'f3'},['a']),{'gup:a':'f1',outvol:'f3'});
  let k={}; assert.deepEqual([.1,.3,.55,.9].map(v=>P.pickup(k,v,k.set??.5)),[false,false,true,true]); k={}; assert(P.pickup(k,.52,.5)&&!P.pickup(k,.9,.1)); k={}; assert.deepEqual([1,1,0,1].map(v=>P.pressed(k,v)),[true,false,false,true]);
  console.log('groups and scenes good');
}
{ // VST3 and CLAP plugins go through the bridge that sits next to our plugin
  const c='UEJYMQErAAAA', dll='C:\\E\\config\\passband\\PassbandMic-ab12.dll', f=(p,x={})=>M.cleanFx({path:p,name:'N',chunk:c,...x});
  assert.deepEqual(['a.VST3','b.clap','c.dll','d'].map(M.formatOf),['VST3','CLAP','VST2','VST2']); assert(!M.cleanFx({path:'C:\\a.vst3'})&&!f('C:\\a.vst3',{chunk:'QUJD'})&&!f('C:\\a.exe')); const a=f('C:\\a.vst3',{delay:96}), b=f('C:\\b.clap'); assert(a.key!==b.key&&a.delay===96); assert.deepEqual(M.cleanFx(JSON.parse(JSON.stringify(a))),a);
  const t=M.micText(G,{...M.newMic(),on:true,slot:0,fx:[a,{...b,on:false},f('C:\\c.dll')]},dll,{channels:1}).split('\r\n'); assert.equal(t[3],`VSTPlugin: Library "C:\\E\\config\\passband\\PassbandBridge-ab12.dll" ChunkData "${c}"`); assert(t[4].includes('"C:\\c.dll"')&&t.length===7&&!t.join().includes('a.vst3'));
  console.log('plugin formats good');
}
