import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {join} from "node:path";

const hash=x=>createHash("sha256").update(x).digest("hex");

// Re-read the FS01 bytes instead of trusting a claimed effect in result.json.
export function stepTrace(dir,clip) {
  const {settings,frames,joins}=clip;
  const [a,b]=["base","candidate"].map((stem,i)=>{
    const packet=readFileSync(join(dir,stem+".koe"));
    const wave=readFileSync(join(dir,stem+".wav"));
    if(hash(packet)!==(i?clip.after_sha256:clip.before_sha256) || hash(wave)!==clip[stem+"_wav_sha256"])
      throw Error("Small step file mismatch: "+stem);
    return packet;
  });
  const count=a.readUInt32LE(12);
  if(a.toString("ascii",0,4)!=="FS01" || a.readUInt32LE(4)!==48000 || !count ||
     a.length!==16+132*count || Math.ceil(a.readUInt32LE(8)/480)!==count ||
     a.length!==b.length || !a.subarray(0,16).equals(b.subarray(0,16))) throw Error("Bad step packet");
  if(!["band","seam","control"].includes(settings.mode)) throw Error("Unknown step");
  const touched=[], ranges=[], permitted=new Set(joins.map(j=>j.frame));
  let bytes=0;
  for(let i=0;i<count;i++) {
    let lo=Infinity,hi=0,n=0;
    for(let offset=0;offset<132;offset++) {
      const p=16+i*132+offset;
      if(a[p]===b[p]) continue;
      const hz=a.readUInt16LE(p-2)/4;
      const db=(b[p]-a[p])/2;
      const ok=settings.mode==="seam" ? permitted.has(i) && db===-0.5 :
        settings.mode==="band" && hz>=settings.hz[0] && hz<settings.hz[1] && db===settings.db;
      if(!ok || offset>=96 || offset%4!==2 || !a[p] || !b[p] || Math.abs(db)!==0.5)
        throw Error("Unexpected FS01 edit at byte "+p);
      lo=Math.min(lo,hz);hi=Math.max(hi,hz);n++;
    }
    if(!n) continue;
    bytes+=n;
    touched.push(i);
    const last=ranges.at(-1);
    if(!last || last.end!==i) ranges.push({start:i,end:i+1,lo,hi,n});
    else { last.end++; last.lo=Math.min(last.lo,lo); last.hi=Math.max(last.hi,hi); last.n+=n; }
  }
  if(bytes!==clip.bytes || JSON.stringify(touched)!==JSON.stringify(frames))
    throw Error("Step log does not match actual changes");
  if(!bytes && clip.base_wav_sha256!==clip.candidate_wav_sha256) throw Error("Non-repeatable render");
  return {ranges,joins,bytes,unverified:clip.unverified,gain:clip.gain,
    before:clip.before_sha256,after:clip.after_sha256,baseAudio:clip.base_wav_sha256,
    candidateAudio:clip.candidate_wav_sha256};
}
