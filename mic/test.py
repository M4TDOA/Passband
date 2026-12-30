import ctypes as C, numpy as np, json, subprocess, glob, wave, sys, os
here=os.path.dirname(os.path.abspath(__file__)); L=C.CDLL(here+'/out/libmic.so')
L.pb_new.restype=C.c_void_p; L.pb_rate.argtypes=[C.c_void_p,C.c_float]; L.pb_attach.argtypes=[C.c_void_p,C.c_void_p,C.c_void_p,C.c_int,C.c_int]
FP=C.POINTER(C.c_float); L.pb_run.argtypes=[C.c_void_p,C.POINTER(FP),C.POINTER(FP),C.c_int]
CTL=64+4*128*4; RINGB=64+32768*8
ctl=np.zeros(CTL//4,np.float32); feed=np.zeros(6*RINGB//4,np.float32); fu=feed.view(np.uint32)
P=ctl[16:16+96]; M=ctl[16+96:16+128]
def base(**k):
    P[:]=0; d=dict(on=1,lowcut=0,nr=0,gt=-60,gr=18,ct=-24,cr=3,ca=6,crel=140,ceil=-1); d.update(k)
    for i,n in enumerate("on gain lowcut nr gate gt gr deess da comp ct cr ca crel out ceil s0 s1 s2 s3 s4 s5 d0 d1 d2 d3 d4 d5 m0 m1 m2 m3 m4 m5 mute nb".split()): P[i]=d.get(n,0)
def run(x,stage=0,sr=48000,block=480,hook=None):
    m=L.pb_new(); L.pb_rate(m,sr); L.pb_attach(m,ctl.ctypes.data,feed.ctypes.data,0,stage)
    if x.ndim==1:x=np.stack([x,x])
    x=np.ascontiguousarray(x,np.float32);o=np.zeros_like(x)
    for i in range(0,x.shape[1]-block+1,block):
        if hook: hook(i)
        a=(FP*2)(*[C.cast(x[c,i:].ctypes.data,FP) for c in(0,1)]);b=(FP*2)(*[C.cast(o[c,i:].ctypes.data,FP) for c in(0,1)]);L.pb_run(m,a,b,block)
    return o
db=lambda x:10*np.log10(np.mean(np.square(x,dtype=np.float64))+1e-14)
rng=np.random.default_rng(1); sr=48000
# 1 transparent when everything is off
x=(rng.normal(size=sr)*.05).astype(np.float32); base(); y=run(x)[0]; print('neutral error dB',round(db(y[9600:]-x[9600:])-db(x),1)); assert db(y[9600:]-x[9600:])-db(x)<-60
base(on=0); assert np.array_equal(run(x)[0],x)
# 2 one-sided mic keeps full level, both sides filled
base(); y=run(np.stack([x,0*x])); assert abs(db(y[1,24000:])-db(x))<.3
# 3 limiter never exceeds ceiling, damaged input never escapes
base(); y=run(x*200,1); print('limiter peak',np.abs(y).max()); assert np.abs(y).max()<=.8914
z=x.copy(); z[5000:5010]=np.nan; z[9000]=np.inf; base(lowcut=80,comp=1,gate=1,deess=1,da=.5,nb=1); P[36:41]=[0,1000,5,1,1]
y=run(run(z),1); assert np.isfinite(y).all() and db(y[0,40000:])>-60; P[36:96]=np.nan; assert np.isfinite(run(x)).all()
# 4 passthrough with a different clock: 44.1 kHz source that runs 300 ppm fast, 440 Hz tone
def feeder(rate,true,f=440,amp=.25):
    fu[:]=0; feed[1]=rate; st={'n':0}
    def h(i):
        n=int((i+4800)/sr*true); k=np.arange(st['n'],n); s=(amp*np.sin(2*np.pi*f*k/true)).astype(np.float32)
        r=feed[16:16+65536].reshape(-1,2); r[k%32768,0]=s; r[k%32768,1]=s; st['n']=n; fu[0]=n
    return h
for rate,true in((44100,44100*1.0003),(48000,48000*.9998),(96000,96000)):
    base(s0=1); y=run(np.zeros(sr*40,np.float32),1,hook=feeder(rate,true))[0][sr*2:]
    seg=y[-sr*8:]; w=np.hanning(len(seg)); F=np.abs(np.fft.rfft(seg*w))**2; k=F.argmax(); tone=F[max(0,k-60):k+60].sum(); thd=10*np.log10((F.sum()-tone)/tone)
    gaps=(np.abs(y).reshape(-1,480).max(1)<.2).sum(); print('passthrough',rate,'freq',round(k*sr/len(seg),2),'junk dB',round(thd,1),'gaps',gaps); assert gaps==0 and thd<-45 and abs(k*sr/len(seg)-440)<2.5
base(s0=1,d0=20); v=np.zeros(sr*6,np.float32); v[sr*3:]=.1*np.sin(np.arange(sr*3)*.01); y=run(v,1,hook=feeder(48000,48000))[0]; F=lambda s:np.abs(np.fft.rfft(s*np.hanning(len(s))))[int(440*len(s)/sr)]
print('duck dB',round(20*np.log10(F(y[sr*4:sr*5])/F(y[sr*2:sr*3])),1)); assert -22<20*np.log10(F(y[sr*4:sr*5])/F(y[sr*2:sr*3]))<-17
# 4b six sources at once, a one-sided cable summed to mono, tight cushion
L.pb_cushion.argtypes=[C.c_void_p,C.c_float]
def six(i):
    n=int((i+4800)); k=np.arange(max(0,n-(480 if i else n)),n)
    for q in range(6):
        o=q*RINGB//4; fu[o]=n; feed[o+1]=48000; r=feed[o+16:o+16+65536].reshape(-1,2); r[k%32768,0]=.05*np.sin(2*np.pi*(300+100*q)*k/48000); r[k%32768,1]=0
fu[:]=0; base(**{f's{q}':1 for q in range(6)},m5=1); y=run(np.zeros(sr*4,np.float32),1,hook=six)[:,sr*2:]; F2=lambda s,f:np.abs(np.fft.rfft(s*np.hanning(len(s))))[int(f*len(s)/sr)]/len(s)*4
lv=[[round(float(F2(y[c],300+100*q)),3) for q in range(6)] for c in(0,1)]; print('six sources L/R',lv); assert all(abs(v-.05)<.003 for v in lv[0]) and max(lv[1][:5])<.002 and abs(lv[1][5]-.05)<.003
# 4b2 a source that arrives late in lumps: the cushion grows until it stops cutting out, and stays small otherwise
def lumpy(late):
    st={'n':0}; fu[:]=0; feed[1]=48000; r=feed[16:16+65536].reshape(-1,2)
    def h(i):
        n=i+2400-(i%late if late else 0)
        if n>st['n']: k=np.arange(st['n'],n); r[k%32768,0]=r[k%32768,1]=.25*np.sin(2*np.pi*440*k/48000); st['n']=n; fu[0]=n
    return h
for late in(0,3360):
    base(s0=1); y=run(np.zeros(sr*12,np.float32),1,hook=lumpy(late))[0]; g=lambda a,b:int((np.abs(y[sr*a:sr*b]).reshape(-1,480).max(1)<.2).sum()); print('late by',late/48,'ms: gaps in first 2 s',g(0,2),', after',g(4,12)); assert g(4,12)==0
# 4c normalizer: quiet and loud passages come together, silence and noise stay down
L.pb_level.argtypes=[C.c_void_p,C.c_int]
def norm(x,level):
    m=L.pb_new();L.pb_rate(m,sr);L.pb_attach(m,None,None,0,2);L.pb_level(m,level);x=np.ascontiguousarray(x,np.float32);o=np.zeros_like(x)
    for i in range(0,x.shape[1]-479,480):
        a=(FP*2)(*[C.cast(x[c,i:].ctypes.data,FP) for c in(0,1)]);b=(FP*2)(*[C.cast(o[c,i:].ctypes.data,FP) for c in(0,1)]);L.pb_run(m,a,b,480)
    return o
pink=np.fft.irfft(np.fft.rfft(rng.normal(size=sr*30))/np.sqrt(np.arange(sr*15+1)+20),sr*30); pink=(pink/pink.std()).astype(np.float32)
seg=lambda x:[db(x[0,sr*a:sr*b]) for a,b in((5,10),(15,20),(25,30))]
amp=np.repeat([10**(-38/20),10**(-14/20),10**(-28/20)],sr*10).astype(np.float32); x=np.stack([pink*amp]*2)
for lv in(0,1,2):
    y=norm(x,lv); q=seg(y); print('normalizer level',lv,'in',[round(v) for v in seg(x)],'out',[round(v,1) for v in q],'spread',round(max(q)-min(q),1),'peak',round(float(np.abs(y).max()),3)); assert np.abs(y).max()<=.97
    if lv==0: assert np.abs(np.array(q)-seg(x)).max()<1
    if lv==1: assert max(q)-min(q)<15
    if lv==2: assert max(q)-min(q)<9
h=np.stack([pink*10**(-62/20)]*2); assert abs(db(norm(h,2)[0,sr*5:])-db(h[0,sr*5:]))<.5; print('background hiss left alone')
# 5 auto-tune on real speech, damaged on purpose
def wav(p): w=wave.open(p); a=np.frombuffer(w.readframes(-1),'<i2').astype(np.float32)/32768; return a.reshape(-1,w.getnchannels())[:,0]
S=np.concatenate([wav(p) for p in sorted(glob.glob('/usr/share/sounds/alsa/*.wav')) if 'Noise' not in p]); S=S/np.abs(S).max()*.5
T=[(100,54.4),(125,57.7),(160,56.8),(200,60.2),(250,60.3),(315,59),(400,62.1),(500,62.1),(630,60.5),(800,56.8),(1000,53.7),(1250,53),(1600,52),(2000,48.7),(2500,48.1),(3150,46.8),(4000,45.6),(5000,44.5),(6300,44.3),(8000,43.7)]
def shape(x,gate):
    fr=x[:len(x)//4096*4096].reshape(-1,4096); l=np.array([db(f) for f in fr]); fr=fr[l>l.max()-22]; A=(np.abs(np.fft.rfft(fr*np.hanning(4096)))**2).mean(0); f=np.fft.rfftfreq(4096,1/sr)
    e=np.array([10*np.log10(A[(f>=c/1.122)&(f<c*1.122)].sum()+1e-14)-t for c,t in T]); return np.sqrt(np.mean((e-np.median(e))**2))
def color(x,cv):
    X=np.fft.rfft(x); f=np.fft.rfftfreq(len(x),1/sr); return np.fft.irfft(X*10**(np.interp(np.log10(f+1),np.log10([1,100,300,1000,4000,8000,24000]),cv)/20),len(x)).astype(np.float32)
def active(x): l=np.array([db(f) for f in x[:len(x)//2400*2400].reshape(-1,2400)]); return db(np.concatenate([[10**(v/20)] for v in l[l>l.max()-22]]))
def lt(x):
    fr=x[:len(x)//4096*4096].reshape(-1,4096); l=np.array([db(f) for f in fr]); fr=fr[l>l.max()-20]; A=(np.abs(np.fft.rfft(fr*np.hanning(4096)))**2).mean(0); f=np.fft.rfftfreq(4096,1/sr)
    e=np.array([10*np.log10(A[(f>=c/1.4)&(f<c*1.4)].sum()+1e-14) for c in (200,300,450,700,1000,1500,2200,3300,5000,7000)]); return e-e.mean()
IN=[];OUT=[]
for name,cv,g,nz in (('muddy, quiet, fan noise',[4,6,8,0,-8,-10,-12],-20,-62),('thin and noisy',[-12,-12,-6,0,3,2,0],-14,-46),('already good',[0]*7,-4,-85),('boomy and hot',[8,10,5,0,-3,-5,-8],2,-60)):
    v=color(S,cv)*10**(g/20); nv=lambda n:color(rng.normal(size=n),[0,0,-2,-6,-12,-16,-20]); n0=nv(sr*3); k=10**(nz/20)/np.sqrt(np.mean(n0**2)); room=(n0*k).astype(np.float32); vo=(v+nv(len(v))*k).astype(np.float32)
    room.tofile('/tmp/n.f32'); vo.tofile('/tmp/v.f32'); t=json.loads(subprocess.check_output([here+'/../target/release/tune','/tmp/n.f32','/tmp/v.f32','48000']))
    assert 'error' not in t,t
    base(gain=t['gain'],lowcut=t['lowcut'],nr=t['nr']/100,gate=t['gate'],gt=t['gateT'],gr=t['gateR'],deess=t['deess'],da=t['deessA']/100,comp=1,ct=t['compT'],cr=t['compR'],out=t['out'],nb=len(t['bands']))
    for i,b in enumerate(t['bands']): P[36+i*5:41+i*5]=[['PK','LSC','HSC'].index(b['t']),b['f'],b['g'],b['q'],1]
    full=np.concatenate([room,vo]); y=run(run(full),1)[0]; ny,vy=y[sr:sr*3-4800],y[sr*3:]
    IN.append(lt(vo));OUT.append(lt(vy))
    s0,s1=active(vo)-db(room),active(vy)-db(ny); e0,e1=shape(vo,0),shape(vy,0)
    print(f"{name}: level {active(vo):.0f} -> {active(vy):.0f} dB, voice above noise {s0:.0f} -> {s1:.0f} dB, tone error {e0:.1f} -> {e1:.1f} dB | gain {t['gain']} nr {t['nr']} cut {t['lowcut']} eq {[(b['f'],b['g']) for b in t['bands']]} deess {t['deessA']} out {t['out']}")
    assert -22<active(vy)<-14 and s1>s0+5 and np.abs(y).max()<.892
sp=lambda a:np.sqrt(np.mean((np.array(a)-np.mean(a,0))**2)); print('tone difference between the four mics: %.1f -> %.1f dB'%(sp(IN),sp(OUT))); assert sp(OUT)<sp(IN)*.75
(room*0).tofile('/tmp/n.f32'); print(subprocess.check_output([here+'/../target/release/tune','/tmp/n.f32','/tmp/n.f32','48000']).decode().strip()[:90])
base(nr=.6); y=run(S*.4)[0]; X=S*.4; cc=np.fft.irfft(np.fft.rfft(y,2**20)*np.conj(np.fft.rfft(X,2**20))); lag=int(cc[:4000].argmax()); print("noise removal delay",round(lag/48,1),"ms"); y=y[lag:]; X=X[:len(y)]
def sg(x): return 10*np.log10(np.abs(np.fft.rfft(x[:len(x)//1024*1024].reshape(-1,1024)*np.hanning(1024)))**2+1e-6)
A,B=sg(X),sg(y); k=A>A.max()-45; print('clean speech changed by noise removal: %.1f dB on average'%np.abs(A-B)[k].mean()); assert np.abs(A-B)[k].mean()<3
import time; base(on=1,gain=6,lowcut=80,nr=.8,gate=1,deess=1,da=.5,comp=1,nb=12); t0=time.time(); run(vo); print('CPU % of one core',round(100*(time.time()-t0)/(len(vo)/sr),1)); print('mic ok')
