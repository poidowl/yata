/**
 * src/lenses/air_caress.mjs — Zero-FFT 1D "Air-Caress vs Electric-Slap" Physical Meter
 *
 * Harvested from poidowl/TTS-LABO (zero-dependency pure JS).
 * Non-veto diagnostic lens measuring 1D time-domain jerk/curvature kinematics,
 * cochlear 1.85-5.6 kHz click crest, and interior pause respiratory floor at 48 kHz.
 */

import { resampleMono } from "./resample.mjs";

const REF_SR = 48000;

function clamp(x, lo, hi) {
  return x < lo ? lo : x > hi ? hi : x;
}

function quantile(arr, q) {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  const pos = clamp(q, 0, 1) * (s.length - 1);
  const i0 = pos | 0;
  const f = pos - i0;
  return i0 + 1 < s.length ? s[i0] * (1 - f) + s[i0 + 1] * f : s[i0];
}

export function measureAirCaress1D(samplesIn, sampleRate = 48000) {
  const x = resampleMono(samplesIn, sampleRate, REF_SR);
  const n = x.length;
  if (n < 1200) {
    return {
      sampleRateRef: REF_SR,
      jerkToVelRatio: 0,
      accelToVelRatio: 0,
      cochlearClickCrest: 0,
      pauseFloorRelDb: -90,
      vacuumPauseFlag: false,
      electricClickFlag: false,
      caressScorePct: 0,
    };
  }

  const win25 = Math.round(0.025 * REF_SR);
  const blockRms = [];
  for (let s = 0; s + win25 <= n; s += win25) {
    let sq = 0;
    for (let i = 0; i < win25; i++) sq += x[s + i] * x[s + i];
    blockRms.push(Math.sqrt(sq / win25));
  }
  const p95Raw = quantile(blockRms, 0.95);
  if (p95Raw <= 1e-6) {
    return {
      sampleRateRef: REF_SR,
      jerkToVelRatio: 0,
      accelToVelRatio: 0,
      cochlearClickCrest: 0,
      pauseFloorRelDb: -90,
      vacuumPauseFlag: false,
      electricClickFlag: false,
      caressScorePct: 0,
    };
  }

  const p95Rms = Math.max(1e-7, p95Raw);
  const actThr = p95Rms * 0.08;
  let firstAct = 0;
  let lastAct = blockRms.length - 1;
  while (firstAct < blockRms.length && blockRms[firstAct] < actThr) firstAct++;
  while (lastAct > firstAct && blockRms[lastAct] < actThr) lastAct--;

  const interiorQuiet = [];
  for (let b = firstAct + 1; b < lastAct; b++) {
    if (blockRms[b] < actThr * 0.5) interiorQuiet.push(blockRms[b]);
  }
  const quietMed = interiorQuiet.length ? quantile(interiorQuiet, 0.5) : quantile(blockRms, 0.10);
  const pauseFloorRelDb = Number((20 * Math.log10(Math.max(1e-6, quietMed / p95Rms))).toFixed(2));

  const scale = 1.0 / p95Rms;
  let d1Sq = 0;
  let d2Sq = 0;
  let activeSamples = 0;
  const jerkSamples = [];

  const aLo = 1.0 - Math.exp((-2.0 * Math.PI * 1850.0) / REF_SR);
  const aHi = 1.0 - Math.exp((-2.0 * Math.PI * 5600.0) / REF_SR);
  let lpLo1 = 0;
  let lpLo2 = 0;
  let lpHi1 = 0;
  const crestWin = Math.round(0.012 * REF_SR);
  let hbSq = 0;
  let hbPeak = 0;
  let hbCount = 0;
  const crests = [];

  const sStart = Math.max(3, firstAct * win25);
  const sEnd = Math.min(n, (lastAct + 1) * win25);

  for (let i = sStart; i < sEnd; i++) {
    const v0 = x[i] * scale;
    const vm1 = x[i - 1] * scale;
    const vm2 = x[i - 2] * scale;
    const vm3 = x[i - 3] * scale;

    const d1 = v0 - vm1;
    const d2 = v0 - 2.0 * vm1 + vm2;
    const d3 = v0 - 3.0 * vm1 + 3.0 * vm2 - vm3;

    d1Sq += d1 * d1;
    d2Sq += d2 * d2;
    activeSamples++;
    if ((i & 3) === 0) jerkSamples.push(Math.abs(d3));

    lpLo1 += aLo * (v0 - lpLo1);
    lpLo2 += aLo * (lpLo1 - lpLo2);
    const hp = v0 - lpLo2;
    lpHi1 += aHi * (hp - lpHi1);
    const hb = Math.abs(lpHi1);

    hbSq += hb * hb;
    if (hb > hbPeak) hbPeak = hb;
    hbCount++;
    if (hbCount >= crestWin) {
      const r = Math.sqrt(hbSq / hbCount);
      if (r > 0.04) crests.push(hbPeak / r);
      hbSq = 0;
      hbPeak = 0;
      hbCount = 0;
    }
  }

  const d1Rms = Math.sqrt(d1Sq / Math.max(1, activeSamples)) || 1e-9;
  const d2Rms = Math.sqrt(d2Sq / Math.max(1, activeSamples));
  const accelToVelRatio = Number((d2Rms / d1Rms).toFixed(3));
  const jerkP995 = quantile(jerkSamples, 0.995);
  const jerkToVelRatio = Number((jerkP995 / d1Rms).toFixed(3));
  const cochlearClickCrest = Number((crests.length ? quantile(crests, 0.85) : 2.5).toFixed(3));

  const vacuumPauseFlag = interiorQuiet.length > 0 && pauseFloorRelDb < -72.0;
  const electricClickFlag = cochlearClickCrest >= 3.95 || jerkToVelRatio >= 3.60;

  const sJerk = clamp(1.0 - Math.max(0, jerkToVelRatio - 1.05) / 2.8, 0, 1);
  const sCurv = clamp(1.0 - Math.max(0, accelToVelRatio - 0.35) / 1.15, 0, 1);
  const sBuzz = clamp(1.0 - Math.max(0, cochlearClickCrest - 2.65) / 1.65, 0, 1);
  const sPause =
    interiorQuiet.length === 0
      ? 0.85
      : pauseFloorRelDb >= -62.0 && pauseFloorRelDb <= -32.0
        ? 1.0
        : clamp(1.0 - Math.abs(pauseFloorRelDb + 47.0) / 38.0, 0, 1);

  const caressScorePct = Math.round((0.34 * sJerk + 0.24 * sCurv + 0.27 * sBuzz + 0.15 * sPause) * 100);

  return {
    sampleRateRef: REF_SR,
    jerkToVelRatio,
    accelToVelRatio,
    cochlearClickCrest,
    pauseFloorRelDb,
    vacuumPauseFlag,
    electricClickFlag,
    caressScorePct,
  };
}
