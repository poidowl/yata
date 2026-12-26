import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {fileURLToPath} from "node:url";
import {encodeWavBuffer} from "../src/wav.mjs";
import {comparisons,compareFrames} from "../bench/genesis_input.mjs";

const cli=fileURLToPath(new URL("../bench/genesis.mjs",import.meta.url));
function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),"yata-genesis-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}
function wav(sr,f) {
  return encodeWavBuffer(Float32Array.from({length:sr/2},(_,i)=>.2*Math.sin(2*Math.PI*f*i/sr)),sr);
}

test("corpus: compare equivalent rates, preserve source, escape markup and refuse overwrite",t=>{
  const dir=fixture(t), out=join(dir,"out");
  mkdirSync(join(dir,"0"));
  writeFileSync(join(dir,"corpus.json"),JSON.stringify([{text:"<img onerror=bad>",split:"test"}]));
  const original=wav(48000,300);
  writeFileSync(join(dir,"0/voice.wav"),original);
  writeFileSync(join(dir,"0/teacher.wav"),wav(24000,300));
  execFileSync(process.execPath,[cli,dir,out]);
  const html=readFileSync(join(out,"index.html"),"utf8");
  assert.ok(html.includes("&lt;img") && !html.includes("<img"));
  new Function(html.split("<script>")[1].split("</script>")[0]);
  const result=JSON.parse(readFileSync(join(out,"genesis.json")));
  assert.equal(result.rows[0].info.hz,24000);
  assert.deepEqual(readFileSync(join(out,result.rows[0].audio[0])),original);
  assert.ok(existsSync(join(out,"axes-corpus.html")));
  assert.throws(()=>execFileSync(process.execPath,[cli,dir,out],{stdio:"ignore"}));
});

test("institute: distinguish source recognition, candidate recognition, teacher and restoration",t=>{
  const dir=fixture(t);
  const records=["asr","kuda","resonance","sieve"].map((method,i)=>({id:"r1-"+(i+1),spec:{method}}));
  writeFileSync(join(dir,"registry.json"),JSON.stringify({records}));
  for(const {id,spec} of records) {
    mkdirSync(join(dir,id));
    const result={features:[{id:2}],summary:{clean:{},candidate:{}}};
    if(spec.method==="asr") result.excerpts=[{id:2,file:"drop-2-1.wav"}];
    if(spec.method==="kuda") result.clips=[{id:2,asr:{candidate:{decoded:"あ"}}}];
    writeFileSync(join(dir,id,"result.json"),JSON.stringify(result));
  }
  const rows=[...comparisons(dir)];
  assert.equal(rows.length,4);
  assert.equal(rows[0].asr.candidate.decoded,"あ");
  assert.equal(rows[0].originalASR.id,"r1-1");
  assert.ok(rows[1].teacher.endsWith("target-2.wav"));
  assert.ok(rows[2].original.endsWith("2-target.wav"));
  assert.equal(rows[3].group,"r1-4-candidate");
  assert.equal([...comparisons(dir,{clip:1})].length,0);
  records[0].id="../outside";
  writeFileSync(join(dir,"registry.json"),JSON.stringify({records}));
  assert.throws(()=>[...comparisons(dir)],/Invalid Genesis/);
});

test("parallel: compare latest round by default and separate FS01 fields",t=>{
  const dir=fixture(t);
  const results=["base","1-C","2-D"].map(name=>({name,rows:[{}]}));
  writeFileSync(join(dir,"results.json"),JSON.stringify({texts:["あ"],results}));
  const data=Buffer.alloc(16+132*2);
  data.write("FS01");
  [48000,960,2].forEach((v,i)=>data.writeUInt32LE(v,4+4*i));
  for(const {name} of results) {
    mkdirSync(join(dir,name));
    const packet=Buffer.from(data);
    if(name==="2-D") {
      packet[148+2]=12;
      packet[148+96]=14;
    }
    writeFileSync(join(dir,name,"0.koe"),packet);
  }
  const [item]=[...comparisons(dir)];
  assert.equal(item.study,"2-D");
  assert.deepEqual(item.fs01,{aligned:true,changed:1,firstMs:10,
    counts:{frequency:0,magnitude:1,phase:0,residual:1}});
  assert.equal([...comparisons(dir,{study:"1-C"})][0].fs01.changed,0);
  writeFileSync(join(dir,"bad"),"bad");
  assert.throws(()=>compareFrames(join(dir,"bad"),join(dir,"base/0.koe")),/Invalid FS01/);
});

test("pairs: load standalone pairs.json with vessel audit and physical lens columns",t=>{
  const dir=fixture(t), out=join(dir,"out");
  writeFileSync(join(dir,"base.wav"),wav(48000,260));
  writeFileSync(join(dir,"cand.wav"),wav(48000,320));
  writeFileSync(join(dir,"orphan.vessel.json"),JSON.stringify({
    schema:"genesis.vessel.v1",
    name:"orphan",
    S:{lambda:1.0,dAlpha:0.0},
    P:{pitchMeanSt:0,bowSt:1.2},
    U:{logSpeed:0},
    A:{coarticulationLogit:0},
  }));
  writeFileSync(join(dir,"pairs.json"),JSON.stringify([
    {id:0,text:"あいうえお",base:"base.wav",after:"cand.wav",voicelaws:"orphan.vessel.json"},
  ]));
  const [item]=[...comparisons(dir)];
  assert.equal(item.method,"pairs");
  assert.equal(item.voicelaws.kind,"vessel");
  assert.equal(item.voicelaws.ok,true);
  execFileSync(process.execPath,[cli,dir,out]);
  const result=JSON.parse(readFileSync(join(out,"genesis.json")));
  assert.ok("mimiDb" in result.rows[0].before.score);
  assert.ok("linkCos" in result.rows[0].before.score);
  assert.ok("caress" in result.rows[0].before.score);
  assert.ok("tractSvd" in result.rows[0].before.score);
  assert.ok("sobriety" in result.rows[0].before.score);
  assert.ok("lagAsym" in result.rows[0].before.score);

  writeFileSync(join(dir,"pairs.json"),JSON.stringify([
    {id:0,base:"../escape.wav",after:"cand.wav"},
  ]));
  assert.throws(()=>[...comparisons(dir)],/Invalid Genesis relative path/);
});
