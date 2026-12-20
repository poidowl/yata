import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,writeFileSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {createHash} from "node:crypto";
import {stepTrace} from "../bench/step_trace.mjs";

test("verify small steps against bytes and detect stale files or undeclared edits",t=>{
  const dir=mkdtempSync(join(tmpdir(),"steps-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const put=(name,data)=>{
    writeFileSync(join(dir,name),data);
    return createHash("sha256").update(data).digest("hex");
  };
  const x=Buffer.alloc(16+132*3);
  x.write("FS01");
  [48000,1440,3].forEach((v,i)=>x.writeUInt32LE(v,4+i*4));
  for(const start of [16,148,280]) { x.writeUInt16LE(14000,start);x[start+2]=133; }
  const y=Buffer.from(x);
  y[18]++;y[150]++;
  const clip={settings:{mode:"band",hz:[3300,6500],db:.5},frames:[0,1],joins:[],bytes:2,
    before_sha256:put("base.koe",x),after_sha256:put("candidate.koe",y),
    base_wav_sha256:put("base.wav","a"),candidate_wav_sha256:put("candidate.wav","b")};
  assert.deepEqual(stepTrace(dir,clip).ranges,[{start:0,end:2,lo:3500,hi:3500,n:2}]);
  assert.throws(()=>stepTrace(dir,{...clip,frames:[1]}),/log/);
  y[19]++;
  put("candidate.koe",y);
  assert.throws(()=>stepTrace(dir,clip),/mismatch/);
  clip.after_sha256=put("candidate.koe",y);
  assert.throws(()=>stepTrace(dir,clip),/Unexpected/);
});
