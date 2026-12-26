import {readFileSync} from "node:fs";
import {decodeWavBuffer} from "../src/wav.mjs";
import {analyzeSamples} from "../src/report.mjs";
import {spectralMotion} from "../src/orthogonality.mjs";

export function responseLab({explain=false,lenses=false}={}) {
  const labels={dip:"短い谷 dB",contour:"ゆっくりした強弱 dB",motion:"音色変化の局所実効次元"};
  if (lenses) {
    Object.assign(labels,{
      mimiDb:"MIMI 0.1 最大突出 dB",
      linkCos:"Link 01 帯域同期コサイン",
      caress:"Air-Caress 空気撫で度 %",
      tractSvd:"Flight 声道 SVD90",
      sobriety:"母音シラフ度 %",
      lagAsym:"Lag-RGB 声門非対称 R",
    });
  }
  const rows=[], excluded={};
  function read(name) {
    const {samples,sampleRate,channels}=decodeWavBuffer(readFileSync(name));
    if (!samples.length || !samples.every(Number.isFinite)) throw Error("Invalid WAV");
    return {samples,sampleRate,channels,numChannels:channels.length};
  }
  
  function measure({samples,sampleRate,channels}) {
    const {features,falsifiers,profile,verdict,lenses:lensData}=analyzeSamples(samples,sampleRate,{
      channels,
      includeProfile:true,
      includeLenses:lenses,
    });
    const motion=spectralMotion(profile);
    const score={dip:features.phraseFlow.dipP90Db,contour:features.phraseFlow.contourRangeDb,
      motion:motion.p90};
    if (lenses && lensData) {
      score.mimiDb=lensData.mimi?.rules?.SOLO?.maxViolationDb ?? 0;
      score.linkCos=lensData.crossBandLink?.diffCosine ?? 0;
      score.caress=lensData.airCaress?.caressScorePct ?? 0;
      score.tractSvd=lensData.flightSvd?.tractSvd90 ?? 0;
      score.sobriety=lensData.vowelSobriety?.sobrietyScorePct ?? 0;
      score.lagAsym=lensData.lagRgb?.glottalCoreAsym ?? 0;
    }
    const fired={};
    for (const f of falsifiers) {
      const key=f.id.split("_")[0];
      if (f.gate || key==="F30") { excluded[key]=f.gate?.tag ?? "orthogonal"; continue; }
      labels[key]=f.name ?? f.id;
      score[key]=f.observed ? f.score : null;
      if (f.observed) fired[key]=f.triggered;
    }
    const extra = explain ? {verdict, evidence:Object.fromEntries(falsifiers
      .filter(f=>f.observed && f.triggered && !f.gate && !f.id.startsWith("F30_"))
      .map(f=>[f.id.split("_")[0],f.evidence]))} : {};
    return {...extra,score,fired,peakMotionSec:motion.peakSec,worstDipSec:features.phraseFlow.worstDipSec};
  }
  
  function contrast(id,before,after,audio) {
    const delta={}, flips={};
    for (const [key,v] of Object.entries(before.score)) {
      delta[key]=Number.isFinite(v) && Number.isFinite(after.score[key]) ? after.score[key]-v : null;
      if (key in before.fired && key in after.fired) flips[key]=before.fired[key]!==after.fired[key];
    }
    const row={id,audio,before,after,delta,flips};
    rows.push(row);
    return row;
  }
  return {labels,rows,excluded,measure,read,contrast};
}
