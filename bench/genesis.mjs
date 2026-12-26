import {copyFileSync, mkdirSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {parseArgs} from "node:util";
import {auditResponses} from "../src/orthogonality.mjs";
import {responseLab} from "./response.mjs";
import {renderAudit} from "./orthogonality_view.mjs";
import {comparisons} from "./genesis_input.mjs";
import {renderGenesis} from "./genesis_view.mjs";

const {values,positionals}=parseArgs({allowPositionals:true,options:{study:{type:"string"},clip:{type:"string"}}});
if(positionals.length!==2 || (values.clip!=null&&!/^\d+$/.test(values.clip)))
  throw Error("node bench/genesis.mjs GENESIS_RESULTS NEW_DIR [--study r1-1] [--clip 0]");
const [root,out]=positionals;
const trials=[...comparisons(root,{study:values.study,clip:values.clip==null?null:Number(values.clip)})];
if(!trials.length) throw Error("No matching completed audio study. Check registry.json or supply a corpus.");
mkdirSync(out,{mode:0o700});
const lab=responseLab({explain:true,lenses:true});
const files=new Map(), cache=new Map(), groups=new Map();
const save=(name,obj)=>writeFileSync(join(out,name),JSON.stringify(obj,null,2));
const audio=path=>{
  if(!files.has(path)) {
    const name="audio-"+files.size+".wav";
    copyFileSync(path,join(out,name));
    files.set(path,name);
  }
  return files.get(path);
};

// Genesis captures 48 kHz mono and a 24 kHz teacher. Measure the entire
// comparison at one rate, without resampling the files used for audition.
function halfRate(x) {
  const h=[];
  for(let i=-32;i<=32;i++)
    h.push((i===0 ? .46:Math.sin(.46*Math.PI*i)/(Math.PI*i))*(.5+.5*Math.cos(Math.PI*i/32)));
  const gain=h.reduce((s,v)=>s+v,0);
  const y=new Float32Array(Math.ceil(x.length/2));
  for(let j=0;j<y.length;j++) {
    let s=0;
    for(let k=0;k<h.length;k++) s+=h[k]*(x[2*j+k-32]??0);
    y[j]=s/gain;
  }
  return y;
}

function measure(file,rate) {
  const key=rate+"/"+file;
  if(!cache.has(key)) {
    const {samples,sampleRate,numChannels}=lab.read(join(out,file));
    if(numChannels!==1 || !(sampleRate===rate || (rate===24000 && sampleRate===48000)))
      throw Error("Expected mono Genesis WAV at 48 kHz or teacher at 24 kHz: "+file);
    const x=sampleRate===rate?samples:halfRate(samples);
    cache.set(key,lab.measure({samples:x,channels:[x],sampleRate:rate}));
  }
  return cache.get(key);
}

for(const {base,after,teacher,original,group,i,...meta} of trials) {
  const id=group+"-"+i;
  const hz=(teacher || meta.method==="corpus")?24000:48000;
  const pair=[audio(base),audio(after)];
  const row=lab.contrast(id,measure(pair[0],hz),measure(pair[1],hz),pair);
  row.info={...meta,i,group,hz};
  if(meta.originalASR) {
    const {id,feature,cuts}=meta.originalASR;
    row.info.originalASR={id,feature,cuts:cuts.map(({path,...cut})=>({...cut,file:audio(path)}))};
  }
  if(teacher||original) {
    const file=audio(teacher??original);
    row.reference={file,kind:teacher?"VOICEVOX":"元のぬくみ",measurement:measure(file,hz)};
  }
  if(!groups.has(group)) groups.set(group,[]);
  groups.get(group).push(row);
  if(meta.step) {
    // Across recipes, keep the same text, code and baseline rendering fixed.
    const key="steps-"+i;
    if(!groups.has(key)) groups.set(key,[]);
    const first=groups.get(key)[0]?.info.step;
    if(first && (first.before!==meta.step.before || first.baseAudio!==meta.step.baseAudio))
      throw Error("Different baselines for clip "+i);
    groups.get(key).push(row);
  }
  console.log(id);
}
const audits=[];
for(const [group,items] of groups) {
  const audit=auditResponses(items);
  const name="axes-"+group;
  // The axis viewer only needs numerical measurements and local audio IDs.
  const rows=items.map(({id,audio,before,after,delta,flips})=>({id,audio,before,after,delta,flips}));
  save(name+".json",audit);
  writeFileSync(join(out,name+".html"),renderAudit({rows,labels:lab.labels,...audit}));
  audits.push({group,count:items.length,effectiveDimension:audit.effectiveDimension});
}
const result={schema:"yata-genesis/1",labels:lab.labels,excluded:lab.excluded,rows:lab.rows,audits};
save("genesis.json",result);
writeFileSync(join(out,"index.html"),renderGenesis(result));
console.log(join(out,"index.html"));
