import {renderAudit} from "./orthogonality_view.mjs";
import {copyFileSync, mkdirSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {decodeWavBuffer, encodeWavBuffer} from "../src/wav.mjs";
import {responseLab} from "./response.mjs";
import {auditResponses} from "../src/orthogonality.mjs";

const args=process.argv.slice(2);
const paired=args[0]==="--pairs";
if (paired) args.shift();
const [dir,...files]=args;
if (!files.length || (paired && files.length%2))
  throw Error("Usage: node bench/orthogonality.mjs [--pairs] NEW_DIR WAV... (pairs: before after ...)");
mkdirSync(dir,{mode:0o700});
const {labels,rows,excluded,measure,read,contrast}=responseLab();
const sources=[];

function rms(x) {
  return Math.sqrt(x.reduce((s,v)=>s+v*v,0)/x.length);
}

// Same input and RMS. Keep the unmodified reference at a common safe gain.
// The injected parameter is controlled; acoustic side effects are measured.
function* trials(x,sr) {
  for (const depth of [0.25,0.55]) {
    for (const hz of [2,9])
      yield [hz+"Hz-"+depth,x.map((v,i)=>v*(1+depth*Math.sin(2*Math.PI*hz*i/sr)))];
    yield ["edge-"+depth,x.map((v,i)=>v+depth*(v-(x[i-1]??v)))];
    let last=0;
    yield ["phase-"+depth,x.map((v,i)=>last=-depth*v+(x[i-1]??0)+depth*last)];
    const mid=Math.floor(x.length/2);
    yield ["notch-"+depth,x.map((v,i)=>v*(1-depth*Math.max(0,1-Math.abs(i-mid)/(.015*sr))))];
  }
}

for (let i=0;i<files.length;i+=paired?2:1) {
  const input=read(files[i]);
  if (paired) {
    const id="pair-"+(i/2+1);
    sources.push({id,before:files[i],after:files[i+1]});
    const other=read(files[i+1]);
    if (input.sampleRate!==other.sampleRate || input.numChannels!==other.numChannels)
      throw Error("Pair needs matching sample rates and channel counts");
    const audio=[id+"-before.wav",id+"-after.wav"];
    audio.forEach((name,k)=>copyFileSync(files[i+k],join(dir,name)));
    contrast(id,measure(input),measure(other),audio);
    continue;
  }
  const {samples:x,sampleRate:sr}=input;
  const variants=[["base",x],...trials(x,sr)];
  const target=rms(x);
  if (!(target>1e-6)) throw Error("Silent mono mix");
  let peak=0;
  for (const item of variants) {
    const gain=target/rms(item[1]);
    item[1]=item[1].map(v=>v*gain);
    for (const v of item[1]) peak=Math.max(peak,Math.abs(v));
  }
  const scale=Math.min(1,.95/peak);
  let base;
  sources.push({id:String(i+1),file:files[i],scale});
  for (const [name,data] of variants) {
    const id=(i+1)+"-"+name;
    const wav=encodeWavBuffer(data.map(x=>x*scale),sr);
    writeFileSync(join(dir,id+".wav"),wav);
    const m=measure(decodeWavBuffer(wav));
    if (name==="base") base=m;
    else contrast(id,base,m,[(i+1)+"-base.wav",id+".wav"]);
  }
}
const audit=auditResponses(rows);
writeFileSync(join(dir,"audit.json"),JSON.stringify({labels,sources,excluded,rows,...audit},null,2));
writeFileSync(join(dir,"index.html"),renderAudit({rows,labels,...audit}));
console.log("contrasts",rows.length,"complete moving axes",audit.completeMoving.length,
  "effective dimension",audit.effectiveDimension?.toFixed(2)??"n/a");
const supported=new Set(audit.axes.filter(a=>a.moving>=3 && a.observed===rows.length).map(a=>a.id));
for (const p of audit.pairs.filter(p=>p.cosine!==null && supported.has(p.a) && supported.has(p.b)).slice(0,5))
  console.log(p.a,p.b,p.cosine.toFixed(3),"inspect",p.witness??"no separation");
