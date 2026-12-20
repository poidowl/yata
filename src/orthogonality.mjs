// Contrast experiments, independent of the verdict policy. No reference to "good".
const dot = (x,y) => x.reduce((s,v,i) => s+v*y[i],0);
const norm = x => Math.sqrt(dot(x,x));
const cosine = (x,y) => {
  const d = norm(x)*norm(y);
  return d ? Math.max(-1, Math.min(1, dot(x,y)/d)) : null;
};

// Effective dimension of local spectral motion, separate from level.
// Five successive 10 ms hops, not five independent observations.
export function spectralMotion(profile) {
  const {frames, spectrogram, hopSize, sampleRate} = profile;
  const width = Math.max(2, Math.round(0.05*sampleRate/hopSize));
  const threshold = Math.max(1e-6,frames.reduce((m,f)=>Math.max(m,f.rms),0)*0.12);
  const run = [], windows = [];
  let peakSec = null, peak = 0;
  frames.forEach((frame,i) => {
    const db = spectrogram.dbMatrix[i];
    if (frame.rms < threshold || !db || db.length!==48) { run.length=0; return; }
    const x = Array.from({length:24},(_,j) =>
      Math.sqrt(10**(db[2*j]/10) + 10**(db[2*j+1]/10)));
    const scale = norm(x);
    if (!(scale>0 && Number.isFinite(scale))) { run.length=0; return; }
    run.push(x.map(v=>v/scale));
    if (run.length<width) return;
    // Participation ratio tr(G)^2 / tr(G^2), G = Gram of unit vectors.
    let energy = width;
    for (let a=0;a<width;a++) for (let b=0;b<a;b++) energy+=2*dot(run[a],run[b])**2;
    const value = width*width/energy;
    windows.push(value);
    if (value>peak) { peak=value; peakSec=frames[i-Math.floor(width/2)].timeSec; }
    run.shift();
  });
  windows.sort((a,b)=>a-b);
  return {windows:windows.length, peakSec,
    p90:windows.length>=8 ? windows[Math.floor(0.9*(windows.length-1))] : null};
}

// Each row is the difference between two measurements of the SAME material.
// Use null for unobserved values. Keep negative cosines: opposing meters can
// describe the same degree of freedom.
export function auditResponses(rows) {
  if (!rows.length || new Set(rows.map(r=>r.id)).size!==rows.length)
    throw Error("Provide uniquely labelled contrasts");
  const ids = [...new Set(rows.flatMap(r=>Object.keys(r.delta)))];
  const axes = ids.map(id=>{
    const values=rows.map(r=>Number.isFinite(r.delta[id]) ? r.delta[id] : null);
    const observed=values.filter(Number.isFinite);
    return {id, values, observed:observed.length, moving:observed.filter(v=>v!==0).length};
  });
  const pairs=[];
  for (const [i,a] of axes.entries()) for (const b of axes.slice(i+1)) {
    const common=rows.map((_,j)=>j).filter(j=>a.values[j]!==null && b.values[j]!==null);
    const x=common.map(j=>a.values[j]), y=common.map(j=>b.values[j]);
    const counts={onlyA:0,onlyB:0,both:0,neither:0};
    const examples={};
    for (const j of common) {
      const flips=rows[j].flips;
      if (!flips || typeof flips[a.id]!=="boolean" || typeof flips[b.id]!=="boolean") continue;
      const key=flips[a.id] ? (flips[b.id]?"both":"onlyA") : (flips[b.id]?"onlyB":"neither");
      counts[key]++;
      examples[key] ??= rows[j].id;
    }
    const c=common.length>=3 ? cosine(x,y) : null;
    if (c===null && !counts.onlyA && !counts.onlyB && !counts.both) continue;
    let witness=null, gap=1e-9;
    if (c!==null) {
      const nx=norm(x), ny=norm(y)*(c<0?-1:1);
      common.forEach((j,k)=>{
        const diff=Math.abs(x[k]/nx-y[k]/ny);
        if (diff>gap) { gap=diff; witness=rows[j].id; }
      });
    }
    pairs.push({a:a.id,b:b.id,n:common.length,cosine:c,counts,examples,
      witness});
  }
  // A common observation space is mandatory for a Gram matrix. Pairwise
  // deletion above is useful for inspection but not for estimating rank.
  const full=axes.filter(a=>a.observed===rows.length && a.moving>0);
  let squares=full.length;
  for (const [i,a] of full.entries()) for (const b of full.slice(i+1))
    squares+=2*cosine(a.values,b.values)**2;
  return {contrasts:rows.length,axes:axes.map(({values,...meta})=>meta),
    completeMoving:full.map(a=>a.id),
    effectiveDimension:rows.length>=3 && squares ? full.length**2/squares : null,
    pairs:pairs.sort((u,v)=>Math.abs(v.cosine??0)-Math.abs(u.cosine??0))};
}
