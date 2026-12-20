import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {encodeWavBuffer} from "../src/wav.mjs";
import {auditResponses, spectralMotion} from "../src/orthogonality.mjs";

test("parallel, opposite and independent responses with incomplete observations",()=>{
  const rows=[1,-1,0,0].map((v,i)=>({id:String(i),delta:{
    x:v, y:-v, z:[0,0,1,-1][i], flat:0, sparse:i===1?null:v
  }}));
  const a=auditResponses(rows);
  const pair=(x,y)=>a.pairs.find(p=>p.a===x&&p.b===y);
  assert.ok(Math.abs(pair("x","y").cosine+1)<1e-12);
  assert.equal(pair("x","y").witness,null);
  assert.equal(pair("x","z").cosine,0);
  assert.equal(pair("x","sparse").n,3);
  assert.deepEqual(a.completeMoving,["x","y","z"]);
  assert.ok(Math.abs(a.effectiveDimension-9/5)<1e-10);
  assert.equal(auditResponses(rows.slice(0,2)).effectiveDimension,null);
  assert.throws(()=>auditResponses([rows[0],rows[0]]));
});

test("identical score trajectories can have different threshold crossings",()=>{
  const rows=[[true,false],[false,true],[true,true],[false,false],[null,true]].map(([a,b],i)=>
    ({id:String(i),delta:{a:a===null?null:i+1,b:i+1},flips:{a,b}}));
  const [p]=auditResponses(rows).pairs;
  assert.deepEqual(p.counts,{onlyA:1,onlyB:1,both:1,neither:1});
  assert.equal(p.examples.onlyB,"1");
  assert.equal(p.n,4);
});

test("local dimension ignores uniform level, distinguishes moving bands and pauses",()=>{
  const frames=Array.from({length:20},(_,i)=>({rms:1,timeSec:i/100}));
  function compute(moving) {
    const dbMatrix=frames.map((_,i)=>Array.from({length:48},(_,b)=>
      (b===2*(moving?i%5:0)?0:-100)-i));
    return spectralMotion({frames,sampleRate:24000,hopSize:240,spectrogram:{dbMatrix}});
  }
  assert.ok(Math.abs(compute(false).p90-1)<1e-8);
  assert.ok(compute(true).p90>4.99);
  frames.forEach((f,i)=>{if(i%5===4) f.rms=0;});
  assert.equal(compute(true).p90,null);
  assert.equal(compute(true).windows,0);
});

test("paired WAV audit, local viewer and no overwrite",()=>{
  const root=mkdtempSync(join(tmpdir(),"yata-audit-"));
  try {
    const wav=join(root,"sample.wav"), out=join(root,"result");
    const pcm=Float32Array.from({length:12000},(_,i)=>.2*Math.sin(i*.07));
    writeFileSync(wav,encodeWavBuffer(pcm,24000));
    const cmd=[fileURLToPath(new URL("../bench/orthogonality.mjs",import.meta.url)),"--pairs",out,wav,wav];
    execFileSync(process.execPath,cmd);
    const report=JSON.parse(readFileSync(join(out,"audit.json")));
    assert.equal(report.completeMoving.length,0);
    assert.equal(report.excluded.F30,"orthogonal");
    assert.ok(!("F9" in report.rows[0].delta));
    assert.deepEqual(readFileSync(join(out,"pair-1-after.wav")),readFileSync(wav));
    const html=readFileSync(join(out,"index.html"),"utf8");
    assert.ok(!html.includes(root));
    new Function(html.split("<script>")[1].split("</script>")[0]);
    assert.throws(()=>execFileSync(process.execPath,cmd,{stdio:"ignore"}));
  } finally { rmSync(root,{recursive:true,force:true}); }
});
