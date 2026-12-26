import {stepTrace} from "./step_trace.mjs";
import {inspectGenesisArtifact} from "../src/lenses/genesis_vessel.mjs";
import {existsSync,readFileSync} from "node:fs";
import {join,resolve,sep} from "node:path";

const json=p=>JSON.parse(readFileSync(p,"utf8"));
const optional=p=>existsSync(p)?json(p):null;
function safeRel(root, rel) {
  if(typeof rel!=="string" || !rel || rel.startsWith("/") || rel.includes("\\") || rel.split("/").includes(".."))
    throw Error("Invalid Genesis relative path: "+rel);
  const absRoot=resolve(root);
  const abs=resolve(absRoot,rel);
  if(abs!==absRoot && !abs.startsWith(absRoot+sep)) throw Error("Genesis path escapes root: "+rel);
  return abs;
}
function check(id, pattern) {
  if(typeof id!=="string" || !pattern.test(id)) throw Error("Invalid Genesis study ID");
  return id;
}
function clipNumber(i) {
  if(!Number.isSafeInteger(i)||i<0) throw Error("Invalid clip number");
  return i;
}

// Only resolve known local layouts. Never execute recipes or follow paths in JSON.
export function* comparisons(root,{study,clip}={}) {
  const want=i=>clip==null || clipNumber(i)===clip;
  const registry=optional(join(root,"registry.json"));
  if(registry) {
    // ASR studies reuse the corpus decode. Keep it apart from new candidate decodes.
    const originalASR=new Map();
    for(const record of registry.records) {
      if(record.error || record.spec.method!=="asr") continue;
      const id=check(record.id,/^r[1-9]\d*-[1-9]\d*$/);
      const result=json(join(root,id,"result.json"));
      for(const feature of result.features) {
        const i=clipNumber(feature.id);
        if(originalASR.has(i)) continue;
        const cuts=(result.excerpts??[]).filter(c=>c.id===i).map(c=>{
          const name=check(c.file,/^drop-\d+-\d+\.wav$/);
          if(!name.startsWith("drop-"+i+"-")) throw Error("Wrong excerpt ID");
          return {mora:c.mora,frames:c.frames,path:join(root,id,name)};
        });
        originalASR.set(i,{id,feature,cuts});
      }
    }
    for(const {id,spec,error} of registry.records) {
      if(error || (study && id!==study)) continue;
      check(id,/^r[1-9]\d*-[1-9]\d*$/);
      const method=spec.method;
      if(!["resonance","sieve","hikkoshi","kuda","small_steps"].includes(method)) continue;
      const dir=join(root,id), result=json(join(dir,"result.json"));
      const clips=new Map((result.clips??[]).map(c=>[c.id,c]));
      for(const feature of result.features) {
        const i=clipNumber(feature.id);
        if(!want(i)) continue;
        const record={i,method,study:id,settings:spec,feature,originalASR:originalASR.get(i)};
        if(method==="small_steps") {
          const folder=join(dir,String(i)), c=clips.get(i);
          yield {...record,group:id,base:join(folder,"base.wav"),after:join(folder,"candidate.wav"),
            text:c.text,trace:c.trace,settings:{...spec,...c.settings},
            step:stepTrace(folder,c),renderer:result.renderer};
        } else if(method==="resonance") {
          yield {...record,group:id,base:join(dir,"base-"+i+".wav"),after:join(dir,i+".wav"),
            teacher:join(dir,"target-"+i+".wav"),settings:{...spec,bands:result.summary.bands,gain_db:result.summary.gain_db}};
        } else if(method==="sieve") {
          for(const scenario of ["clean","flat","tilt","chaos","candidate"]) {
            if(!result.summary[scenario]) continue;
            const stem=join(dir,i+"-"+scenario);
            yield {...record,group:id+"-"+scenario,scenario,base:stem+"-before.wav",after:stem+".wav",
              original:join(dir,i+"-target.wav"),settings:{...spec,rank:result.summary.rank,
                strength:result.summary.strength,source:result.summary.source}};
          }
        } else {
          const c=clips.get(i);
          yield {...record,group:id,base:join(dir,String(i),"base.wav"),after:join(dir,String(i),"candidate.wav"),
            settings:{...spec,strength:result.summary.strength},asr:c?.asr,changed:c?.changed};
        }
      }
    }
    return;
  }
  const run=optional(join(root,"results.json"));
  if(run) {
    const base=run.results.find(r=>r.name==="base");
    if(!base) throw Error("Missing parallel baseline");
    const last=Math.max(...run.results.map(r=>Number(r.name.split("-")[0])||0));
    for(const item of run.results) {
      if(item===base) continue;
      const name=check(item.name,/^[1-9]\d*-(?:[A-E]|mix)$/);
      if(study ? study!==name : !name.startsWith(last+"-")) continue;
      for(const [i,text] of run.texts.entries()) {
        if(!want(i)) continue;
        const left=join(root,"base",String(i)), right=join(root,name,String(i));
        yield {i,group:name,study:name,method:"parallel",text,base:left+".wav",after:right+".wav",
          settings:{base:base.recipe,candidate:item.recipe,eligible:item.eligible},
          feature:{base:base.rows[i]?.metrics,candidate:item.rows[i]?.metrics},
          trace:{base:optional(left+".json"),candidate:optional(right+".json")},
          fs01:compareFrames(left+".koe",right+".koe")};
      }
    }
    return;
  }
  const pairs=optional(join(root,"pairs.json"));
  if(pairs) {
    if(!Array.isArray(pairs)) throw Error("Invalid pairs.json: expected array");
    for(const [idx,row] of pairs.entries()) {
      const i=row.id!=null && Number.isSafeInteger(row.id) ? clipNumber(row.id) : idx;
      if(!want(i) || (study && study!=="pairs")) continue;
      const rec={
        i,group:row.group??"pairs",study:row.study??"pairs",method:"pairs",
        text:row.text??"",
        base:safeRel(root,row.base),
        after:safeRel(root,row.after),
      };
      if(row.teacher) rec.teacher=safeRel(root,row.teacher);
      if(row.gvox) rec.gvox=inspectGenesisArtifact(safeRel(root,row.gvox));
      if(row.voicelaws) rec.voicelaws=inspectGenesisArtifact(safeRel(root,row.voicelaws));
      yield rec;
    }
    return;
  }
  const corpus=json(join(root,"corpus.json"));
  for(const [i,row] of corpus.entries()) {
    if(!want(i)||study && study!=="corpus") continue;
    const dir=join(root,String(i));
    yield {i,group:"corpus",study:"corpus",method:"corpus",text:row.text,
      base:join(dir,"voice.wav"),after:join(dir,"teacher.wav"),
      settings:{reading:row.reading,split:row.split},trace:{base:optional(join(dir,"trace.json"))}};
  }
}

// Slot differences are not physical partial tracks. Never compare by position
// across retimed or incompatible packets.
export function compareFrames(a,b) {
  if(!existsSync(a)||!existsSync(b)) return null;
  const [x,y]=[a,b].map(p=>readFileSync(p));
  for(const data of [x,y]) {
    if(data.length<16 || data.toString("ascii",0,4)!=="FS01" || data.readUInt32LE(4)!==48000 ||
       data.length!==16+132*data.readUInt32LE(12) ||
       Math.ceil(data.readUInt32LE(8)/480)!==data.readUInt32LE(12)) throw Error("Invalid FS01");
  }
  if(!x.subarray(0,16).equals(y.subarray(0,16))) return {aligned:false};
  const counts={frequency:0,magnitude:0,phase:0,residual:0};
  let firstMs=null,changed=0;
  for(let p=16;p<x.length;p+=132) {
    const keys=new Set();
    for(let j=0;j<132;j++) if(x[p+j]!==y[p+j])
      keys.add(j>=96?"residual":["frequency","frequency","magnitude","phase"][j%4]);
    if(keys.size) { changed++; firstMs??=(p-16)/132*10; }
    for(const k of keys) counts[k]++;
  }
  return {aligned:true,changed,firstMs,counts};
}
