// Local, deterministic diagnostic for the restricted Chromium / Node Dawn build.
// Browser: await checkPhase(navigator.gpu). Node: await checkPhase(gpu, globals).
// No imports, remote inputs, provider selection, or changes to the original test.
const feature = 'chromium-experimental-super-resolution';
const w=1280, h=720, W=1920, H=1080, N=W*H, guard=24, rows=H/3;
const five=[[-.25,.125],[.25,-.125],[.125,.25],[-.125,-.25],[0,-1/6]];
function halton(i,base) {
  let v=0;
  for(let f=1/base;i>0;i=Math.floor(i/base),f/=base) v+=(i%base)*f;
  return v-.5;
}
const cycle=Array.from({length:18},(_,t)=>{
  const index=(t+1)%18;
  return index===0 ? five[4] : [halton(index+1,2),halton(index+1,3)];
});
const C=3/16, pi=Math.PI, pixels=(W-2*guard)*(rows-2*guard);
const bands = swap => swap ? ['gray40','textured25','gray25'] : ['gray40','gray25','textured25'];
const requireValue = (ok,msg) => { if(!ok) throw new Error('checkPhase: '+msg); };

// Geometry displacement j moves a sample to (i+.5-jx, k+.5-jy).
// The primary axis is zero at the last sample for both signs. The metadata
// multiplier is deliberately absent here so the ablation never changes pixels.
function params(sign, [jx,jy], swap) {
  return new Float32Array([jx===0 ? 0 : sign*Math.sin(-pi*jx),
    C*Math.cos(pi*jy/2), C*Math.sin(pi*jy/2), Number(swap)]);
}
function metadata([signal,background], multiplier, vertical=false) {
  const shift=signal && multiplier ? signal*multiplier : 0;
  return vertical ? [background,shift] : [shift,background];
}

const shader = /* wgsl */ `
override vertical: bool = false;
@group(0) @binding(0) var<uniform> u: vec4f;
@vertex fn vs(@builtin(vertex_index) i:u32) -> @builtin(position) vec4f {
  let p = array<vec2f,3>(vec2f(-1.0,-1.0),vec2f(3.0,-1.0),vec2f(-1.0,3.0));
  return vec4f(p[i],0.0,1.0);
}
struct Out {
  @location(0) color: vec4f,
  @location(1) depth: f32,
  @location(2) motion: vec2f,
}
@fragment fn fs(@builtin(position) p:vec4f) -> Out {
  let row = u32(p.y);
  let axes = select(p.xy,p.yx,vertical);
  let textured = select(row >= 480u, (row >= 240u && row < 480u), (u.w > 0.5));
  let pattern = array<f32,4>(u.y,u.z,-u.y,-u.z);
  let base = 0.5 + select(0.0,pattern[u32(axes.y) % 4u],textured);
  let delta = select(0.25,0.4,row < 240u) * u.x;
  let v = base + select(delta,-delta,(u32(axes.x) & 1u) != 0u);
  return Out(vec4f(v,v,v,1.0),0.5,vec2f(0.0));
}
`;

// For targets B±Q and outputs M±D, the pooled MSE is exactly
// mean((M-B)^2) + mean((D-Q)^2). Current-only output implies D=0.
// At scale 1.5 the sine on the tested axis is the triplet [-1/2, 1, -1/2].
function score(a,b,swap,vertical=false) {
  const out={};
  for(const [i,name] of bands(swap).entries()) {
    const amplitude=i===0 ? .4 : .25, bound=amplitude/Math.SQRT2;
    let common=0, signed=0, split=0, dot=0;
    for(let y=i*rows+guard; y<(i+1)*rows-guard; ++y) {
      for(let x=guard,p=y*W+guard; x<W-guard; ++x,++p) {
        const cross=vertical ? x : y;
        const base=.5+(name==='textured25' ? C*Math.cos(pi*((cross+.5)/1.5-.5)/2) : 0);
        const q=amplitude*((vertical ? y : x)%3===1 ? 1 : -.5);
        const m=.5*(a[p]+b[p]), d=.5*(a[p]-b[p]);
        common+=(m-base)**2;
        signed+=(d-q)**2;
        split+=d*d;
        dot+=d*q;
      }
    }
    const pooledRMSE=Math.sqrt((common+signed)/pixels), pairDifferenceRMS=2*Math.sqrt(split/pixels);
    out[name]={
      statelessMinimumRMSE:bound, pooledRMSE, pairDifferenceRMS,
      commonRMSE:Math.sqrt(common/pixels), signedRMSE:Math.sqrt(signed/pixels),
      phaseTransfer:dot/(pixels*bound**2), signedMSEGain:1-signed/(pixels*bound**2),
      belowBound:pooledRMSE<bound-1e-9,
      passesMargins:pooledRMSE<bound-.0001 && pairDifferenceRMS>.001,
    };
  }
  return out;
}

function compare(a,b) {
  let squared=0,maxAbs=0;
  for(let p=0;p<N;p++){
    const d=a[p]-b[p];
    squared+=d*d;
    maxAbs=Math.max(maxAbs,Math.abs(d));
  }
  return {rms:Math.sqrt(squared/N),maxAbs};
}

function halfTable() {
  const f=new Float32Array(65536);
  for(let i=0;i<32768;i++){
    const e=i>>>10, m=i&1023;
    f[i]=e===31 ? NaN : e===0 ? m*2**-24 : (1024+m)*2**(e-25);
    f[i+32768]=-f[i];
  }
  return f;
}

export async function checkPhase(gpu, globals=globalThis, options={}) {
  const axis=options.axis ?? 'X';
  requireValue(axis==='X' || axis==='Y','axis must be X or Y');
  const vertical=axis==='Y', swap=options.swap===true;
  const zeroAxis=options['zero'+axis]===true, replay=options.replay===true;
  const measure=(a,b)=>score(a,b,swap,vertical);
  const steps=options.halton===true ? cycle : five;
  const {GPUTextureUsage:T,GPUBufferUsage:B,GPUMapMode:M}=globals;
  const adapter=await gpu.requestAdapter({powerPreference:'high-performance'});
  requireValue(adapter?.features.has(feature),'feature unavailable');
  const device=await adapter.requestDevice({requiredFeatures:[feature]});
  const q=device.queue, owned=[], half=halfTable();
  const own=t=>{owned.push(t);return t;};
  let frames=0, resets=0, readbacks=0, scopes=0;
  try {
    requireValue(device.features.has(feature) && typeof q.experimentalReconstructFrame==='function',
      'device or queue missing the restricted interface');
    for(const kind of ['internal','out-of-memory','validation']) {device.pushErrorScope(kind);scopes++;}
    const formats=['rgba16float','r32float','rg16float'];
    const inputs=formats.map(format=>own(device.createTexture({
      size:[w,h],format,usage:T.TEXTURE_BINDING|T.RENDER_ATTACHMENT,
    })));
    const dst=own(device.createTexture({size:[W,H],format:formats[0],
      usage:T.TEXTURE_BINDING|T.STORAGE_BINDING|T.COPY_SRC}));
    const colorAttachments=inputs.map(t=>({
      view:t.createView(),loadOp:'clear',storeOp:'store',clearValue:[0,0,0,0],
    }));
    const buf=own(device.createBuffer({size:16,usage:B.UNIFORM|B.COPY_DST}));
    const stage=own(device.createBuffer({size:8*N,usage:B.COPY_DST|B.MAP_READ}));
    const module=device.createShaderModule({code:shader,label:'matched current images'});
    const errorsInShader=(await module.getCompilationInfo()).messages.filter(m=>m.type==='error');
    requireValue(!errorsInShader.length,errorsInShader.map(m=>m.lineNum+' '+m.message).join(' / '));
    const pipeline=await device.createRenderPipelineAsync({layout:'auto',
      vertex:{module,entryPoint:'vs'},fragment:{module,entryPoint:'fs',constants:{vertical:Number(vertical)},targets:formats.map(format=>({format}))}});
    const group=device.createBindGroup({layout:pipeline.getBindGroupLayout(0),
      entries:[{binding:0,resource:{buffer:buf}}]});

    function draw(sign,step,factor,reset) {
      q.writeBuffer(buf,0,params(sign,step,swap));
      const encoder=device.createCommandEncoder();
      const pass=encoder.beginRenderPass({colorAttachments});
      pass.setPipeline(pipeline);pass.setBindGroup(0,group);pass.draw(3);pass.end();
      q.submit([encoder.finish()]);
      const [jx,jy]=metadata(step,factor,vertical);
      q.experimentalReconstructFrame(inputs[0],inputs[1],inputs[2],dst,jx,jy,reset);
      frames++;
      if(reset) resets++;
    }
    async function capture(sign,factor,single=false) {
      if(single) draw(sign,steps.at(-1),factor,true);
      else steps.forEach((step,i)=>draw(sign,step,factor,i===0));
      const encoder=device.createCommandEncoder();
      encoder.copyTextureToBuffer({texture:dst},{buffer:stage,bytesPerRow:W*8},[W,H]);
      q.submit([encoder.finish()]);
      await stage.mapAsync(M.READ);
      try {
        const data=new Uint16Array(stage.getMappedRange()), red=new Float32Array(N);
        requireValue(data.length===N*4,'incomplete readback');
        for(let p=0,i=0;p<N;p++,i+=4) {
          if(data[i+3]!==0x3c00 || !Number.isFinite(half[data[i]]+half[data[i+1]]+half[data[i+2]]))
            throw new Error('checkPhase: nonopaque or nonfinite pixel '+p+' at frame '+frames);
          red[p]=half[data[i]];
        }
        options.onReadback?.(data);
        readbacks++;
        return red;
      } finally {stage.unmap();}
    }
    const fresh=await capture(1,1,true);
    const a=await capture(1,1);
    const normal=measure(a,await capture(-1,1));
    const reversed=measure(await capture(1,-1),await capture(-1,-1));
    const zero=zeroAxis ? measure(await capture(1,0),await capture(-1,0)) : null;
    const replayError=replay ? compare(a,await capture(1,1)) : null;
    const resetError=compare(fresh,await capture(-1,1,true));
    while(scopes){
      scopes--;
      const error=await device.popErrorScope();
      requireValue(!error,error?.message);
    }
    const close=r=>r.rms<=1/1024 && r.maxAbs<=1/256;
    const errors=[];
    if(!close(resetError)) errors.push('cut differs from fresh');
    if(replay && !close(replayError)) errors.push('replay changed A');
    if(!normal.textured25.passesMargins) errors.push('textured pair missed original margins');
    if(!(normal.textured25.signedRMSE<reversed.textured25.signedRMSE))
      errors.push('declared jitter did not beat reversed '+axis+' on signed detail');
    return {ok:!errors.length, errors, feature, input:[w,h], output:[W,H], frames,resets,readbacks,
      axis,projectedOffsets:steps.map(step=>metadata(step,1,vertical)), pixelsChecked:N*readbacks, finiteRGB:true, alphaOne:true, metric:'linear red',
      bandsTopToBottom:bands(swap), guardPixels:guard, scoredPixelsPerBand:pixels,
      fresh:measure(fresh,fresh),normal,['reversed'+axis]:reversed,['zero'+axis]:zero,resetError,replayError,
      texturedMinusGraySignedGain:normal.textured25.signedMSEGain-normal.gray25.signedMSEGain};
  } finally {
    while(scopes){scopes--;await device.popErrorScope().catch(()=>{});}
    for(const item of owned) item.destroy();
    device.destroy();
  }
}

// CPU-only. The analytic oracle uses direct sine/cosine samples instead of
// the shader's parity and quarter-cycle lookup, including the nonzero last Y.
export function phaseSelfTest() {
  const test=(ok,msg)=>requireValue(ok,'CPU '+msg);
  const near=(a,b,t=2e-7)=>Math.abs(a-b)<=t;
  let minStd=Infinity, checked=0;
  for(const steps of [five,cycle]) {
    const last=steps.at(-1);
    test(last[0]===0 && last[1]===-1/6,'last phase');
    for(const step of steps) {
      const [jx,jy]=step;
      test(Math.abs(jx)<.5 && Math.abs(jy)<.5 && jy!==0,'jitter range');
      for(const factor of [-1,0,1]){
        const [x,y]=metadata(step,factor);
        test(x===factor*jx && y===jy,'X-only ablation');
        const [vx,vy]=metadata(step,factor,true);
        test(vx===jy && vy===factor*jx,'Y-only ablation');
      }
      for(const swap of [false,true]){
        const a=params(1,step,swap), b=params(-1,step,swap);
        if(step===last) test(a.every((v,i)=>Object.is(v,b[i])),'matched current uniforms');
        const row=k=>[a[1],a[2],-a[1],-a[2]][(k+4)%4];
        if(step===last) for(let k=0;k<4;k++){
          const mean=(row(k-1)+row(k)+row(k+1))/3;
          const variance=([-1,0,1].reduce((s,i)=>s+(row(k+i)-mean)**2,0))/3;
          minStd=Math.min(minStd,Math.sqrt(variance));
        }
        for(let k=0;k<h;k++) for(let i=0;i<2;i++){
          const band=Math.floor(k/240), textured=bands(swap)[band]==='textured25';
          const amplitude=band===0 ? .4 : .25;
          const base=.5+(textured ? C*Math.cos(pi*(k-jy)/2) : 0);
          const hidden=amplitude*Math.sin(pi*(i-jx));
          const value=u=>.5+((u[3] ? band===1 : band===2) ? row(k) : 0)
            +(i===0 ? 1 : -1)*u[0]*amplitude;
          test(near(value(a),base+hidden) && near(value(b),base-hidden),'sample signs');
          test(value(a)>0 && value(a)<1 && value(b)>0 && value(b)<1,'LDR range');
          checked++;
        }
      }
    }
  }
  test(minStd>.09,'nonzero local variance');
  const a=new Float32Array(N), b=new Float32Array(N), common=new Float32Array(N);
  for(let y=0,p=0;y<H;y++) {
    const baseline=.5+(y>=2*rows ? C*Math.cos(pi*((y+.5)/1.5-.5)/2) : 0);
    for(let x=0;x<W;x++,p++){
      const q=(y<rows ? .4 : .25)*Math.sin(pi*((x+.5)/1.5-.5));
      a[p]=baseline+q; b[p]=baseline-q; common[p]=baseline;
    }
  }
  const ideal=score(a,b,false), reversed=score(b,a,false), stateless=score(common,common,false);
  for(const name of bands(false)){
    const bound=(name==='gray40' ? .4 : .25)/Math.SQRT2;
    test(near(ideal[name].pooledRMSE,0) && near(ideal[name].phaseTransfer,1),'ideal');
    test(near(reversed[name].pooledRMSE,2*bound) && near(reversed[name].phaseTransfer,-1),'reversed');
    test(near(stateless[name].pooledRMSE,bound) && stateless[name].pairDifferenceRMS===0,'floor');
    test(!stateless[name].passesMargins && ideal[name].passesMargins,'quality gate');
  }
  return {ok:true,sourcePairsChecked:checked,minCurrentRowStdBeforeHalf:minStd,
    finalOffset:[...five.at(-1)],scoredPixelsPerBand:pixels,
    texturedIdeal:ideal.textured25,texturedStateless:stateless.textured25,texturedReversed:reversed.textured25};
}
