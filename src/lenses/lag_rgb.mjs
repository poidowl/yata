/**
 * src/lenses/lag_rgb.mjs — Zero-FFT 1D Speech Waveform 3-Tier Log-Lag RGB Skeleton & Renderers
 *
 * Harvested from poidowl/TTS-LABO (zero-dependency pure JS + node:zlib PNG encoder).
 * Non-veto diagnostic lens:
 *   - Tier 1 (0.25..2.2 ms): Vocal-tract cavity skeleton (F1/F2/F3 / VTL)
 *   - Tier 2 (2.2..16.0 ms): Glottal pitch & closure-snap asymmetry (R)
 *   - Tier 3 (16.0..760 ms): Cross-mora recurrence & lung drawdown
 */

import zlib from "node:zlib";
import { resampleMono } from "./resample.mjs";

export const WORK_SR = 48000;

function evalCorr1D(sig, c0, K, lagExact, minValidIdx) {
  const base0 = c0 - K;
  const base1 = c0 - lagExact - K;
  if (base0 < 2 || base1 < minValidIdx - K || base1 + K + 2 >= sig.length) return 0;
  let m0 = 0;
  let m1 = 0;
  let cnt = 0;
  for (let k = 0; k < K; k += 2) {
    m0 += sig[base0 + k];
    const p = base1 + k;
    const p0 = p | 0;
    const f = p - p0;
    m1 += sig[p0] * (1 - f) + sig[p0 + 1] * f;
    cnt++;
  }
  m0 /= cnt;
  m1 /= cnt;
  let dot = 0;
  let v0 = 0;
  let v1 = 0;
  for (let k = 0; k < K; k += 2) {
    const a = sig[base0 + k] - m0;
    const p = base1 + k;
    const p0 = p | 0;
    const f = p - p0;
    const b = sig[p0] * (1 - f) + sig[p0 + 1] * f - m1;
    dot += a * b;
    v0 += a * a;
    v1 += b * b;
  }
  if (v0 < 1e-12 || v1 < 1e-12) return 0;
  return Math.max(0, dot / (Math.sqrt(v0 * v1) + 1e-12));
}

function median(arr) {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length & 1 ? s[mid] : 0.5 * (s[mid - 1] + s[mid]);
}

function percentile(arr, q) {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  const pos = Math.max(0, Math.min(s.length - 1, q * (s.length - 1)));
  const i0 = Math.floor(pos);
  const f = pos - i0;
  return i0 + 1 < s.length ? s[i0] * (1 - f) + s[i0 + 1] * f : s[i0];
}

function makeEmptyAnalysis(durMs, minTauMs, maxTauMs, nLog, nLin) {
  const logTauMs = [];
  for (let i = 0; i < nLog; i++) {
    logTauMs.push(Number((minTauMs * Math.pow(maxTauMs / minTauMs, i / Math.max(1, nLog - 1))).toFixed(3)));
  }
  const linStep = maxTauMs / Math.max(1, nLin);
  const linTauMs = [];
  for (let i = 1; i <= nLin; i++) linTauMs.push(Number((i * linStep).toFixed(2)));
  return {
    durationMs: Number(durMs.toFixed(1)),
    workSampleRate: WORK_SR,
    stepMs: 10,
    minTauMs,
    maxTauMs,
    tMs: [0],
    logTauMs,
    linTauMs,
    fHz: null,
    nT: 1,
    nLog,
    nLin: 0,
    nF: 0,
    logRgb: new Uint8Array(nLog * 3),
    logLag: new Uint8Array(nLog),
    linRgb: null,
    linLag: null,
    stft: null,
    summary: {
      voicedFrames: 0,
      medianF0Hz: 0,
      medianT0Ms: 0,
      f0SpanSemitones: 0,
      cavityMedianMs: 0,
      cavityEquivHz: 0,
      glottalCoreAsym: 0,
      voicedBreathLeak: 0,
      turbulenceRatio: 0,
      closureGaps: 0,
      macroRecurrenceP90: 0,
      lungDropDb: 0,
      flags: [],
    },
  };
}

export function analyzeLagRgb(samplesIn, sampleRate = 48000, opts = {}) {
  const minTauMs = opts.minTauMs ?? 0.25;
  const maxTauMs = opts.maxTauMs ?? 760.0;
  const nLog = opts.nLog ?? 172;
  const nLin = opts.nLin ?? 152;
  const maxColumns = opts.maxColumns ?? 180;
  const trimSilence = opts.trimSilence ?? false;
  const includeStft = opts.includeStft ?? false;

  const raw48 = resampleMono(samplesIn, sampleRate, WORK_SR);
  if (raw48.length < 480) {
    if (opts.strict) throw new Error("Audio clip too short for lag analysis (< 10 ms)");
    return makeEmptyAnalysis((raw48.length / WORK_SR) * 1000, minTauMs, maxTauMs, nLog, nLin);
  }

  let globalPeak = 0;
  for (let i = 0; i < raw48.length; i++) {
    const a = Math.abs(raw48[i]);
    if (a > globalPeak) globalPeak = a;
  }
  if (globalPeak < 1e-7) {
    return makeEmptyAnalysis((raw48.length / WORK_SR) * 1000, minTauMs, maxTauMs, nLog, nLin);
  }

  let startIdx = 0;
  let endIdx = raw48.length;
  if (trimSilence) {
    const thr = globalPeak * 0.015;
    let first = 0;
    let last = raw48.length - 1;
    while (first < last && Math.abs(raw48[first]) < thr) first++;
    while (last > first && Math.abs(raw48[last]) < thr) last--;
    startIdx = Math.max(0, first - Math.round(0.025 * WORK_SR));
    endIdx = Math.min(raw48.length, last + Math.round(0.045 * WORK_SR));
  }

  const nActive = Math.max(480, endIdx - startIdx);
  let pk = 1e-6;
  for (let i = startIdx; i < endIdx; i++) {
    const a = Math.abs(raw48[i]);
    if (a > pk) pk = a;
  }
  const buf = new Float32Array(endIdx);
  for (let i = 0; i < endIdx; i++) buf[i] = raw48[i] / pk;

  const durMs = (nActive / WORK_SR) * 1000;
  const stepMs = opts.stepMs ?? Math.max(5, Math.min(25, Math.round(durMs / maxColumns)));
  const stepSamples = Math.max(96, Math.round((stepMs / 1000) * WORK_SR));

  const tMs = [];
  for (let off = 0; off + 64 < nActive; off += stepSamples) {
    tMs.push(Number(((off / WORK_SR) * 1000).toFixed(1)));
  }
  if (!tMs.length) tMs.push(0);
  const nT = tMs.length;

  const logTauMs = [];
  for (let i = 0; i < nLog; i++) {
    logTauMs.push(Number((minTauMs * Math.pow(maxTauMs / minTauMs, i / Math.max(1, nLog - 1))).toFixed(3)));
  }
  const linStep = maxTauMs / nLin;
  const linTauMs = [];
  for (let i = 1; i <= nLin; i++) linTauMs.push(Number((i * linStep).toFixed(2)));

  function highpass1D(src, rSmooth, rCut) {
    const n = src.length;
    const ps1 = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) ps1[i + 1] = ps1[i] + src[i];
    const b1 = (ps, i, r) => {
      const a = Math.max(0, i - r);
      const b = Math.min(n, i + r + 1);
      return (ps[b] - ps[a]) / (b - a);
    };
    const p1 = new Float32Array(n);
    for (let i = 0; i < n; i++) p1[i] = b1(ps1, i, rSmooth) - b1(ps1, i, rCut);
    const ps2 = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) ps2[i + 1] = ps2[i] + p1[i];
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = p1[i] - b1(ps2, i, rCut);
    return out;
  }

  const yHi = highpass1D(buf, 2, 16);
  const yMid = highpass1D(buf, 5, 34);

  let posCube = 0;
  let negCube = 0;
  for (let i = Math.max(4, startIdx); i < endIdx; i += 2) {
    const dx = buf[i] - buf[i - 2];
    if (dx > 0) posCube += dx * dx * dx;
    else negCube += (-dx) * (-dx) * (-dx);
  }
  const snapSign = negCube >= posCube ? -1 : 1;
  const snapBuf = new Float32Array(buf.length);
  for (let i = 2; i < buf.length; i++) {
    const s = (buf[i] - buf[i - 2]) * snapSign;
    snapBuf[i] = s > 0 ? s : 0;
  }

  const stride = 48; // 1.0 ms @ 48 kHz
  const nGrid = Math.max(1, Math.floor(buf.length / stride));
  const eArr = new Float32Array(nGrid);
  const rawAsym = new Float32Array(nGrid);
  const turbArr = new Float32Array(nGrid);
  const rMaxArr = new Float32Array(nGrid);
  const bestPitchLagMs = new Float32Array(nGrid);
  const KP = 336; // 7.0 ms

  for (let g = 0; g < nGrid; g++) {
    const c = g * stride;
    const wE = 120;
    let s2 = 0;
    let cntE = 0;
    for (let i = Math.max(2, c - wE); i < Math.min(buf.length, c + wE); i++) {
      s2 += buf[i] * buf[i];
      cntE++;
    }
    const rms = Math.sqrt(s2 / Math.max(1, cntE));
    const db = 20 * Math.log10(rms + 1e-6);
    const eNorm = rms < 0.0056 ? 0 : Math.max(0, Math.min(1, (db + 45) / 41.5));
    eArr[g] = eNorm;

    let rMax = 0;
    let bestLagS = 0;
    if (rms >= 0.0056 && c >= KP + 540) {
      for (let lag = 108; lag <= 528; lag += 8) {
        const r = evalCorr1D(buf, c, KP, lag, KP + 4);
        if (r > rMax) {
          rMax = r;
          bestLagS = lag;
        }
      }
      if (bestLagS >= 216) {
        const halfLag = bestLagS >> 1;
        const rHalf = evalCorr1D(buf, c, KP, halfLag, KP + 4);
        if (rHalf >= rMax * 0.92) {
          bestLagS = halfLag;
          rMax = rHalf;
        }
      }
    }
    rMaxArr[g] = rMax;
    bestPitchLagMs[g] = bestLagS > 0 ? (bestLagS / WORK_SR) * 1000 : 0;

    const wA = 288;
    let dx2 = 0;
    let dx3 = 0;
    let maxPos = 0;
    let maxNeg = 0;
    let cntA = 0;
    for (let i = Math.max(4, c - wA); i < Math.min(buf.length, c + wA); i += 2) {
      const dx = buf[i] - buf[i - 2];
      dx2 += dx * dx;
      dx3 += dx * dx * dx;
      if (dx > maxPos) maxPos = dx;
      if (-dx > maxNeg) maxNeg = -dx;
      cntA++;
    }
    const sDx = Math.sqrt(dx2 / Math.max(1, cntA) + 1e-12);
    const skew3 = rms < 0.006 ? 0 : Math.abs(dx3 / Math.max(1, cntA)) / (sDx * sDx * sDx + 1e-12);
    const pkRatio = Math.abs(maxPos - maxNeg) / (maxPos + maxNeg + 1e-9);
    const voiceGate = Math.max(0, Math.min(1, (rMax - 0.48) / 0.36));
    const combAsym =
      0.62 * Math.max(0, Math.min(1, (skew3 - 0.08) / 0.52)) +
      0.38 * Math.max(0, Math.min(1, (pkRatio - 0.10) / 0.34));
    rawAsym[g] = Math.max(0, Math.min(1, combAsym * 1.22)) * voiceGate;

    const wT = 108;
    let tDx2 = 0;
    let tD2x2 = 0;
    let cntT = 0;
    for (let i = Math.max(4, c - wT); i < Math.min(buf.length, c + wT); i += 2) {
      const dx = buf[i] - buf[i - 2];
      const d2x = buf[i] - 2 * buf[i - 2] + buf[i - 4];
      tDx2 += dx * dx;
      tD2x2 += d2x * d2x;
      cntT++;
    }
    const curv = Math.sqrt(tD2x2 / Math.max(1, cntT) + 1e-12) / Math.sqrt(tDx2 / Math.max(1, cntT) + 1e-12);
    const curvNorm = Math.max(0, Math.min(1, (curv - 1.06) / 0.56));
    const aper = Math.max(0, Math.min(1, (0.90 - rMax) / 0.50));
    const breathShimmer = 0.34 * Math.max(0, Math.min(1, (curv - 1.16) / 0.45)) * voiceGate;
    const eCons = eNorm > 0 ? Math.pow(eNorm, 0.55) : 0;
    turbArr[g] = Math.max(0, Math.min(1, (curvNorm * aper * 1.50 + breathShimmer) * eCons));
  }

  const asymArr = new Float32Array(nGrid);
  for (let g = 0; g < nGrid; g++) {
    let s = 0;
    let w = 0;
    for (let d = -7; d <= 7; d++) {
      const j = g + d;
      if (j >= 0 && j < nGrid) {
        const wt = 1 - Math.abs(d) / 8;
        s += rawAsym[j] * wt;
        w += wt;
      }
    }
    asymArr[g] = w > 0 ? s / w : 0;
  }

  const minValidIdx = Math.max(KP + 8, startIdx > 480 ? 8 : KP + 8);

  function bandPresence(subSig, c0, KCav) {
    let eSub = 0;
    let eBroad = 0;
    for (let k = 0; k < KCav; k += 2) {
      const s = subSig[c0 - KCav + k];
      const b = buf[c0 - KCav + k];
      eSub += s * s;
      eBroad += b * b;
    }
    if (eBroad < 1e-11) return 0;
    return Math.min(1.0, Math.pow(Math.sqrt(eSub / eBroad) * 3.4, 0.75));
  }

  function evalUnifiedLag(c0, tauMs) {
    const lag = (tauMs / 1000) * WORK_SR;
    if (c0 - lag < minValidIdx) return [0, 0];
    if (tauMs < 2.65) {
      const KCav = 144;
      const wHi = Math.max(0, Math.min(1, (1.05 - tauMs) / 0.45));
      const rHi = wHi > 0.01 ? evalCorr1D(yHi, c0, KCav, lag, minValidIdx) * bandPresence(yHi, c0, KCav) : 0;
      const rMid = wHi < 0.99 ? evalCorr1D(yMid, c0, KCav, lag, minValidIdx) * bandPresence(yMid, c0, KCav) : 0;
      const rCav = Math.min(1, (wHi * rHi + (1 - wHi) * rMid) * 1.38);
      if (tauMs <= 1.95) return [rCav, rCav];
      const wRaw = (tauMs - 1.95) / 0.70;
      const rFull = evalCorr1D(buf, c0, KP, lag, minValidIdx);
      const rS = evalCorr1D(snapBuf, c0, KP, lag, minValidIdx);
      return [(1 - wRaw) * rCav + wRaw * rFull, (1 - wRaw) * rCav + wRaw * rS];
    }
    const KW = tauMs < 18 ? KP : 220;
    const rW = evalCorr1D(buf, c0, KW, lag, minValidIdx);
    const rS = evalCorr1D(snapBuf, c0, KW, lag, minValidIdx);
    return [rW, rS];
  }

  function buildGrid(tauList, isLog) {
    const nR = tauList.length;
    const rgb = new Uint8Array(nR * nT * 3);
    const lag = new Uint8Array(nR * nT);

    for (let ti = 0; ti < nT; ti++) {
      const c0 = startIdx + Math.round((tMs[ti] / 1000) * WORK_SR);
      const g0 = Math.min(nGrid - 1, Math.max(0, Math.round(c0 / stride)));
      const e0 = eArr[g0];
      const a0 = asymArr[g0];
      const tb0 = turbArr[g0];

      for (let ri = 0; ri < nR; ri++) {
        const tauCenter = tauList[ri];
        const c1Center = c0 - (tauCenter / 1000) * WORK_SR;
        const pixIdx = ri * nT + ti;
        if (c1Center < minValidIdx || e0 <= 0) continue;

        let rWave = 0;
        let rSnap = 0;
        if (!isLog) {
          [rWave, rSnap] = evalUnifiedLag(c0, tauCenter);
        } else {
          const tauLo = ri > 0 ? Math.sqrt(tauList[ri - 1] * tauCenter) : tauCenter * 0.96;
          const tauHi = ri + 1 < nR ? Math.sqrt(tauCenter * tauList[ri + 1]) : tauCenter * 1.04;
          const spanMs = tauHi - tauLo;
          if (spanMs <= 1.2) {
            [rWave, rSnap] = evalUnifiedLag(c0, tauCenter);
          } else {
            const nSub = Math.min(16, Math.max(2, Math.ceil(spanMs / 0.95)));
            let maxRW = 0;
            let sumRW = 0;
            let maxRS = 0;
            let sumRS = 0;
            for (let s = 0; s < nSub; s++) {
              const subTau = tauLo + ((s + 0.5) / nSub) * spanMs;
              const [rw, rs] = evalUnifiedLag(c0, subTau);
              if (rw > maxRW) maxRW = rw;
              sumRW += rw;
              if (rs > maxRS) maxRS = rs;
              sumRS += rs;
            }
            rWave = 0.88 * maxRW + 0.12 * (sumRW / nSub);
            rSnap = 0.88 * maxRS + 0.12 * (sumRS / nSub);
          }
        }

        const g1 = Math.min(nGrid - 1, Math.max(0, Math.round(c1Center / stride)));
        const e1 = eArr[g1];
        const a1 = asymArr[g1];
        const tb1 = turbArr[g1];
        const ePair = Math.sqrt(e0 * e1);

        const valG = Math.max(0, Math.min(1, Math.pow(ePair, 0.84) * Math.pow(rWave, 0.84)));
        const asymPair = Math.sqrt(a0 * a1);
        const snapTerm = 0.22 + 0.78 * Math.pow(Math.max(rWave, rSnap), 0.78);
        const valR = Math.max(0, Math.min(1, Math.pow(ePair, 0.82) * Math.pow(asymPair, 0.68) * snapTerm * 1.48));
        const valB = Math.max(0, Math.min(1, 0.60 * tb0 + 0.26 * tb1 + 0.54 * Math.sqrt(tb0 * tb1)));

        rgb[pixIdx * 3] = Math.round(valR * 255);
        rgb[pixIdx * 3 + 1] = Math.round(valG * 255);
        rgb[pixIdx * 3 + 2] = Math.round(valB * 255);
        lag[pixIdx] = Math.round(rWave * 255);
      }
    }
    return { rgb, lag };
  }

  const logGrid = buildGrid(logTauMs, true);
  const linGrid = opts.skipLinear ? null : buildGrid(linTauMs, false);

  let stft = null;
  let fHz = null;
  let nF = 0;
  if (includeStft) {
    nF = 56;
    const nWin = 1024;
    fHz = [];
    for (let fi = 1; fi <= nF; fi++) fHz.push(Math.round((fi * 2 * WORK_SR) / nWin));
    const stftRaw = new Float32Array(nF * nT);
    let maxDb = -100;
    for (let ti = 0; ti < nT; ti++) {
      const c0 = startIdx + Math.round((tMs[ti] / 1000) * WORK_SR);
      for (let fi = 1; fi <= nF; fi++) {
        let re = 0;
        let im = 0;
        const w0 = (2 * Math.PI * (fi * 2)) / nWin;
        for (let n = 0; n < nWin; n += 4) {
          const idx = c0 - (nWin >> 1) + n;
          if (idx < 0 || idx >= buf.length) continue;
          const h = 0.5 * (1 - Math.cos((2 * Math.PI * n) / nWin));
          const s = buf[idx] * h;
          re += s * Math.cos(w0 * n);
          im -= s * Math.sin(w0 * n);
        }
        const magDb = 10 * Math.log10(re * re + im * im + 1e-9);
        stftRaw[(fi - 1) * nT + ti] = magDb;
        if (magDb > maxDb) maxDb = magDb;
      }
    }
    stft = new Uint8Array(nF * nT);
    for (let i = 0; i < stftRaw.length; i++) {
      stft[i] = Math.round(Math.max(0, Math.min(1, (stftRaw[i] - (maxDb - 46)) / 46)) * 255);
    }
  }

  const analysis = {
    durationMs: Number(durMs.toFixed(1)),
    workSampleRate: WORK_SR,
    stepMs,
    minTauMs,
    maxTauMs,
    tMs,
    logTauMs,
    linTauMs,
    fHz,
    nT,
    nLog,
    nLin: linGrid ? nLin : 0,
    nF,
    logRgb: logGrid.rgb,
    logLag: logGrid.lag,
    linRgb: linGrid ? linGrid.rgb : null,
    linLag: linGrid ? linGrid.lag : null,
    stft,
  };

  analysis.summary = summarizeLagRgb(analysis, { eArr, asymArr, turbArr, rMaxArr, bestPitchLagMs, startIdx, stride });
  return analysis;
}

export function summarizeLagRgb(analysis, internals) {
  const { nT, nLog, tMs, logTauMs, logRgb, logLag } = analysis;
  const { eArr, asymArr, turbArr, rMaxArr, bestPitchLagMs, startIdx, stride } = internals;

  const f0List = [];
  const coreRatios = [];
  const leakRatios = [];
  const activeEnergies = [];
  let turbCols = 0;
  let silentClosures = 0;
  let inSpeech = false;
  let prevSilent = false;

  for (let ti = 0; ti < nT; ti++) {
    const c0 = startIdx + Math.round((tMs[ti] / 1000) * WORK_SR);
    const g0 = Math.min(eArr.length - 1, Math.max(0, Math.round(c0 / stride)));
    const e = eArr[g0];
    if (e > 0.08) {
      inSpeech = true;
      activeEnergies.push(e);
      prevSilent = false;
    } else if (inSpeech && !prevSilent) {
      silentClosures++;
      prevSilent = true;
    }

    if (turbArr[g0] > 0.35 && rMaxArr[g0] < 0.72) turbCols++;
    if (rMaxArr[g0] >= 0.68 && bestPitchLagMs[g0] >= 2.0 && bestPitchLagMs[g0] <= 12.5 && e > 0.15) {
      f0List.push(1000 / bestPitchLagMs[g0]);
      coreRatios.push(asymArr[g0]);
      leakRatios.push(turbArr[g0]);
    }
  }

  const cavPeakTaus = [];
  for (let ti = 0; ti < nT; ti++) {
    const c0 = startIdx + Math.round((tMs[ti] / 1000) * WORK_SR);
    const g0 = Math.min(eArr.length - 1, Math.max(0, Math.round(c0 / stride)));
    if (rMaxArr[g0] < 0.68 || eArr[g0] < 0.20) continue;
    let wLogSum = 0;
    let wSum = 0;
    for (let ri = 2; ri + 1 < nLog; ri++) {
      const tau = logTauMs[ri];
      if (tau < 0.30) continue;
      if (tau > 1.95) break;
      const gPrev = logRgb[((ri - 1) * nT + ti) * 3 + 1];
      const gCur = logRgb[(ri * nT + ti) * 3 + 1];
      const gNext = logRgb[((ri + 1) * nT + ti) * 3 + 1];
      if (gCur >= gPrev && gCur >= gNext && gCur > 18) {
        wLogSum += Math.log(tau) * gCur;
        wSum += gCur;
      }
    }
    if (wSum > 0) cavPeakTaus.push(Math.exp(wLogSum / wSum));
  }

  const macroPeaks = [];
  for (let ti = 0; ti < nT; ti++) {
    let colMax = 0;
    for (let ri = 0; ri < nLog; ri++) {
      const tau = logTauMs[ri];
      if (tau < 110 || tau > 720) continue;
      const lVal = logLag[ri * nT + ti] / 255;
      if (lVal > colMax) colMax = lVal;
    }
    if (colMax > 0.05) macroPeaks.push(colMax);
  }

  let lungDropDb = 0;
  if (activeEnergies.length >= 6) {
    const nHead = Math.max(2, Math.floor(activeEnergies.length * 0.35));
    const nTail = Math.max(2, Math.floor(activeEnergies.length * 0.30));
    const eHead = median(activeEnergies.slice(0, nHead));
    const eTail = median(activeEnergies.slice(activeEnergies.length - nTail));
    lungDropDb = Number(((eHead - eTail) * 41.5).toFixed(2));
  }

  const medF0 = median(f0List);
  const p10F0 = percentile(f0List, 0.10);
  const p90F0 = percentile(f0List, 0.90);
  const f0SpanSt = p10F0 > 20 && p90F0 > p10F0 ? 12 * Math.log2(p90F0 / p10F0) : 0;
  const cavMedMs = median(cavPeakTaus);
  const macroP90 = percentile(macroPeaks, 0.90);
  const glottalCore = median(coreRatios);
  const breathLeak = median(leakRatios);

  const flags = [];
  if (macroPeaks.length >= 5 && macroP90 > 0.86 && f0SpanSt < 1.2) {
    flags.push("MACRO_COPY_RIGIDITY");
  }
  if (f0List.length >= 4 && glottalCore < 0.24) {
    flags.push("LOW_GLOTTAL_ASYMMETRY");
  }
  if (activeEnergies.length >= 10 && Math.abs(lungDropDb) < 0.35) {
    flags.push("FLAT_ENERGY_WALL");
  }

  return {
    voicedFrames: f0List.length,
    medianF0Hz: Number(medF0.toFixed(1)),
    medianT0Ms: medF0 > 0 ? Number((1000 / medF0).toFixed(2)) : 0,
    f0SpanSemitones: Number(f0SpanSt.toFixed(2)),
    cavityMedianMs: Number(cavMedMs.toFixed(3)),
    cavityEquivHz: cavMedMs > 0 ? Math.round(1000 / cavMedMs) : 0,
    glottalCoreAsym: Number(glottalCore.toFixed(3)),
    voicedBreathLeak: Number(breathLeak.toFixed(3)),
    turbulenceRatio: Number((turbCols / Math.max(1, nT)).toFixed(3)),
    closureGaps: Math.max(0, silentClosures - 1),
    macroRecurrenceP90: Number(macroP90.toFixed(3)),
    lungDropDb,
    flags,
  };
}

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(typeStr, dataBytes) {
  const len = dataBytes.length;
  const out = new Uint8Array(12 + len);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, len, false);
  for (let i = 0; i < 4; i++) out[4 + i] = typeStr.charCodeAt(i);
  out.set(dataBytes, 8);
  dv.setUint32(8 + len, crc32(out.subarray(4, 8 + len)), false);
  return out;
}

const FONT_5X7 = {
  "0": [0x0e,0x11,0x13,0x15,0x19,0x11,0x0e], "1": [0x04,0x0c,0x04,0x04,0x04,0x04,0x0e],
  "2": [0x0e,0x11,0x01,0x06,0x08,0x10,0x1f], "3": [0x1f,0x02,0x04,0x02,0x01,0x11,0x0e],
  "4": [0x02,0x06,0x0a,0x12,0x1f,0x02,0x02], "5": [0x1f,0x10,0x1e,0x01,0x01,0x11,0x0e],
  "6": [0x06,0x08,0x10,0x1e,0x11,0x11,0x0e], "7": [0x1f,0x01,0x02,0x04,0x08,0x08,0x08],
  "8": [0x0e,0x11,0x11,0x0e,0x11,0x11,0x0e], "9": [0x0e,0x11,0x11,0x0f,0x01,0x02,0x0c],
  "A": [0x0e,0x11,0x11,0x1f,0x11,0x11,0x11], "B": [0x1e,0x11,0x11,0x1e,0x11,0x11,0x1e],
  "C": [0x0e,0x11,0x10,0x10,0x10,0x11,0x0e], "D": [0x1c,0x12,0x11,0x11,0x11,0x12,0x1c],
  "E": [0x1f,0x10,0x10,0x1e,0x10,0x10,0x1f], "F": [0x1f,0x10,0x10,0x1e,0x10,0x10,0x10],
  "G": [0x0e,0x11,0x10,0x17,0x11,0x11,0x0f], "H": [0x11,0x11,0x11,0x1f,0x11,0x11,0x11],
  "I": [0x0e,0x04,0x04,0x04,0x04,0x04,0x0e], "L": [0x10,0x10,0x10,0x10,0x10,0x10,0x1f],
  "M": [0x11,0x1b,0x15,0x15,0x11,0x11,0x11], "P": [0x1e,0x11,0x11,0x1e,0x10,0x10,0x10],
  "R": [0x1e,0x11,0x11,0x1e,0x14,0x12,0x11], "S": [0x0f,0x10,0x10,0x0e,0x01,0x01,0x1e],
  "T": [0x1f,0x04,0x04,0x04,0x04,0x04,0x04], "V": [0x11,0x11,0x11,0x11,0x11,0x0a,0x04],
  "a": [0x00,0x00,0x0e,0x01,0x0f,0x11,0x0f], "b": [0x10,0x10,0x1e,0x11,0x11,0x11,0x1e],
  "c": [0x00,0x00,0x0e,0x10,0x10,0x11,0x0e], "d": [0x01,0x01,0x0f,0x11,0x11,0x11,0x0f],
  "e": [0x00,0x00,0x0e,0x11,0x1f,0x10,0x0e], "g": [0x00,0x0f,0x11,0x11,0x0f,0x01,0x0e],
  "h": [0x10,0x10,0x1e,0x11,0x11,0x11,0x11], "i": [0x04,0x00,0x0c,0x04,0x04,0x04,0x0e],
  "k": [0x10,0x10,0x12,0x14,0x18,0x14,0x12], "l": [0x0c,0x04,0x04,0x04,0x04,0x04,0x0e],
  "m": [0x00,0x00,0x1a,0x15,0x15,0x11,0x11], "n": [0x00,0x00,0x1e,0x11,0x11,0x11,0x11],
  "o": [0x00,0x00,0x0e,0x11,0x11,0x11,0x0e], "p": [0x00,0x1e,0x11,0x11,0x1e,0x10,0x10],
  "r": [0x00,0x00,0x16,0x19,0x10,0x10,0x10], "s": [0x00,0x00,0x0f,0x10,0x0e,0x01,0x1e],
  "t": [0x08,0x08,0x1c,0x08,0x08,0x09,0x06], "u": [0x00,0x00,0x11,0x11,0x11,0x13,0x0d],
  "v": [0x00,0x00,0x11,0x11,0x11,0x0a,0x04], "y": [0x00,0x11,0x11,0x11,0x0f,0x01,0x0e],
  "z": [0x00,0x00,0x1f,0x02,0x04,0x08,0x1f], ".": [0x00,0x00,0x00,0x00,0x00,0x0c,0x0c],
  "-": [0x00,0x00,0x00,0x1f,0x00,0x00,0x00], "(": [0x02,0x04,0x08,0x08,0x08,0x04,0x02],
  ")": [0x08,0x04,0x02,0x02,0x02,0x04,0x08], ":": [0x00,0x0c,0x0c,0x00,0x0c,0x0c,0x00],
  "/": [0x01,0x02,0x02,0x04,0x08,0x08,0x10], " ": [0x00,0x00,0x00,0x00,0x00,0x00,0x00],
};

function drawText(rgbImg, imgW, imgH, x0, y0, str, color = [180, 190, 208], scale = 1) {
  let cx = x0;
  for (let idx = 0; idx < str.length; idx++) {
    const glyph = FONT_5X7[str[idx]] || FONT_5X7[" "];
    for (let gy = 0; gy < 7; gy++) {
      const rowBits = glyph[gy];
      for (let gx = 0; gx < 5; gx++) {
        if ((rowBits >> (4 - gx)) & 1) {
          for (let sy = 0; sy < scale; sy++) {
            for (let sx = 0; sx < scale; sx++) {
              const px = cx + gx * scale + sx;
              const py = y0 + gy * scale + sy;
              if (px >= 0 && px < imgW && py >= 0 && py < imgH) {
                const off = (py * imgW + px) * 3;
                rgbImg[off] = color[0];
                rgbImg[off + 1] = color[1];
                rgbImg[off + 2] = color[2];
              }
            }
          }
        }
      }
    }
    cx += 6 * scale;
  }
}

export function renderLagPng(analysis, opts = {}) {
  const width = Math.max(240, opts.width ?? 880);
  const height = Math.max(180, opts.height ?? 460);
  const scaleMode = opts.scale === "lin" ? "lin" : "log";
  const maxTauCap = opts.maxTauMs ?? analysis.maxTauMs;

  const padL = 96;
  const padR = 24;
  const padT = 26;
  const padB = 42;
  const plotW = Math.max(100, width - padL - padR);
  const plotH = Math.max(100, height - padT - padB);

  const taus = scaleMode === "lin" && analysis.linTauMs ? analysis.linTauMs : analysis.logTauMs;
  const srcRgb = scaleMode === "lin" && analysis.linRgb ? analysis.linRgb : analysis.logRgb;
  let visRows = taus.length;
  for (let i = 0; i < taus.length; i++) {
    if (taus[i] > maxTauCap + 0.5) {
      visRows = Math.max(8, i);
      break;
    }
  }

  const canvas = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    canvas[i * 3] = 14;
    canvas[i * 3 + 1] = 17;
    canvas[i * 3 + 2] = 24;
  }

  const nT = Math.max(1, analysis.nT || 1);
  for (let py = 0; py < plotH; py++) {
    const rf = (1 - (py + 0.5) / plotH) * Math.max(0, visRows - 1);
    const r0 = Math.max(0, Math.min(visRows - 1, Math.floor(rf)));
    const r1 = Math.min(visRows - 1, r0 + 1);
    const fr = rf - r0;

    for (let px = 0; px < plotW; px++) {
      const tf = nT > 1 ? ((px + 0.5) / plotW) * (nT - 1) : 0;
      const t0 = Math.max(0, Math.min(nT - 1, Math.floor(tf)));
      const t1 = Math.min(nT - 1, t0 + 1);
      const ft = tf - t0;

      const i00 = (r0 * nT + t0) * 3;
      const i01 = (r0 * nT + t1) * 3;
      const i10 = (r1 * nT + t0) * 3;
      const i11 = (r1 * nT + t1) * 3;
      const dst = ((padT + py) * width + (padL + px)) * 3;

      for (let c = 0; c < 3; c++) {
        const v0 = srcRgb[i00 + c] * (1 - ft) + srcRgb[i01 + c] * ft;
        const v1 = srcRgb[i10 + c] * (1 - ft) + srcRgb[i11 + c] * ft;
        const norm = (v0 * (1 - fr) + v1 * fr) / 255;
        const floor = c === 0 ? 8 : c === 1 ? 10 : 16;
        const gam = c === 1 ? 0.82 : 0.80;
        canvas[dst + c] = Math.min(255, Math.round(floor + (255 - floor) * Math.pow(Math.max(0, norm), gam)));
      }
    }
  }

  for (let x = padL; x < padL + plotW; x++) {
    for (const y of [padT, padT + plotH - 1]) {
      const o = (y * width + x) * 3;
      canvas[o] = 75; canvas[o + 1] = 85; canvas[o + 2] = 105;
    }
  }
  for (let y = padT; y < padT + plotH; y++) {
    for (const x of [padL, padL + plotW - 1]) {
      const o = (y * width + x) * 3;
      canvas[o] = 75; canvas[o + 1] = 85; canvas[o + 2] = 105;
    }
  }

  if (scaleMode === "log" && taus.length >= 2) {
    const tMin = taus[0];
    const tMax = taus[visRows - 1];
    for (const divTau of [2.2, 16.0]) {
      if (divTau > tMin * 1.1 && divTau < tMax * 0.92) {
        const frac = Math.log(divTau / tMin) / Math.log(tMax / tMin);
        const y = Math.round(padT + (1 - frac) * plotH);
        for (let x = padL + 2; x < padL + plotW - 2; x += 6) {
          for (let dx = 0; dx < 3 && x + dx < padL + plotW; dx++) {
            const o = (y * width + (x + dx)) * 3;
            canvas[o] = Math.min(255, canvas[o] + 75);
            canvas[o + 1] = Math.min(255, canvas[o + 1] + 80);
            canvas[o + 2] = Math.min(255, canvas[o + 2] + 90);
          }
        }
      }
    }

    const ticks = [
      [0.3, "0.3ms(3.3k)"], [0.6, "0.6ms(1.7k)"], [1.25, "1.25ms(800)"],
      [4.0, "4ms(250Hz)"], [8.3, "8.3ms(120Hz)"], [25, "25ms"],
      [80, "80ms"], [240, "240ms"], [600, "600ms"],
    ];
    let lastY = 9999;
    for (const [tv, lbl] of ticks) {
      if (tv < tMin * 0.98 || tv > tMax * 1.02) continue;
      const frac = Math.log(tv / tMin) / Math.log(tMax / tMin);
      const y = Math.round(padT + (1 - frac) * plotH);
      if (Math.abs(y - lastY) < 14) continue;
      drawText(canvas, width, height, Math.max(4, padL - lbl.length * 6 - 6), y - 3, lbl, [175, 188, 210], 1);
      lastY = y;
    }
  }

  const maxT = analysis.tMs?.[nT - 1] || 0;
  if (maxT > 0) {
    const tStep = maxT > 2000 ? 500 : maxT > 900 ? 200 : 100;
    for (let t = 0; t <= maxT; t += tStep) {
      const x = Math.round(padL + (t / maxT) * plotW);
      const s = t + "ms";
      drawText(canvas, width, height, Math.max(padL, Math.min(width - s.length * 6 - 4, x - s.length * 3)), padT + plotH + 8, s, [175, 188, 210], 1);
    }
  } else {
    drawText(canvas, width, height, padL, padT + plotH + 8, "0ms", [175, 188, 210], 1);
  }
  drawText(canvas, width, height, padL, 8, `R:Asym  G:LagMatch  B:Turb  F0:${analysis.summary.medianF0Hz}Hz`, [215, 224, 238], 1);

  const rawScanlines = new Uint8Array(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 3);
    rawScanlines[rowStart] = 0;
    rawScanlines.set(canvas.subarray(y * width * 3, (y + 1) * width * 3), rowStart + 1);
  }

  const ihdr = new Uint8Array(13);
  const idv = new DataView(ihdr.buffer);
  idv.setUint32(0, width, false);
  idv.setUint32(4, height, false);
  ihdr[8] = 8;
  ihdr[9] = 2;
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;

  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const cIhdr = makeChunk("IHDR", ihdr);
  const cIdat = makeChunk("IDAT", zlib.deflateSync(rawScanlines, { level: 6 }));
  const cIend = makeChunk("IEND", new Uint8Array(0));

  const out = Buffer.allocUnsafe(sig.length + cIhdr.length + cIdat.length + cIend.length);
  let off = 0;
  for (const part of [sig, cIhdr, cIdat, cIend]) {
    out.set(part, off);
    off += part.length;
  }
  return out;
}

export function renderLagSvg(analysis, opts = {}) {
  const scaleMode = opts.scale === "lin" ? "lin" : "log";
  const taus = scaleMode === "lin" && analysis.linTauMs ? analysis.linTauMs : analysis.logTauMs;
  const srcRgb = scaleMode === "lin" && analysis.linRgb ? analysis.linRgb : analysis.logRgb;
  const maxTauCap = opts.maxTauMs ?? analysis.maxTauMs;

  let visRows = taus.length;
  for (let i = 0; i < taus.length; i++) {
    if (taus[i] > maxTauCap + 0.5) {
      visRows = Math.max(8, i);
      break;
    }
  }

  const nT = Math.max(1, analysis.nT || 1);
  const padL = 88;
  const padR = 20;
  const padT = 24;
  const padB = 38;
  const plotW = 560;
  const plotH = 300;
  const W = padL + plotW + padR;
  const H = padT + plotH + padB;
  const cellW = (plotW / nT).toFixed(2);
  const cellH = (plotH / Math.max(1, visRows)).toFixed(2);

  const rects = [];
  for (let ri = 0; ri < visRows; ri++) {
    const y = (padT + ((visRows - 1 - ri) / Math.max(1, visRows)) * plotH).toFixed(2);
    for (let ti = 0; ti < nT; ti++) {
      const p = (ri * nT + ti) * 3;
      const r = srcRgb[p];
      const g = srcRgb[p + 1];
      const b = srcRgb[p + 2];
      if (r < 3 && g < 3 && b < 3) continue;
      const cr = Math.min(255, Math.round(9 + 246 * Math.pow(r / 255, 0.80)));
      const cg = Math.min(255, Math.round(12 + 243 * Math.pow(g / 255, 0.82)));
      const cb = Math.min(255, Math.round(18 + 237 * Math.pow(b / 255, 0.80)));
      const x = (padL + (ti / nT) * plotW).toFixed(2);
      rects.push(`<rect x="${x}" y="${y}" width="${cellW}" height="${cellH}" fill="rgb(${cr},${cg},${cb})"/>`);
    }
  }

  const s = analysis.summary;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">`,
    `<rect x="0" y="0" width="${W}" height="${H}" fill="#0e1118"/>`,
    `<rect x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="#090c12" stroke="#4b5569" stroke-width="1"/>`,
    rects.join(""),
    `<text x="${padL}" y="16" fill="#d7e0ee" font-family="monospace" font-size="11">yata lag-rgb | F0=${s.medianF0Hz}Hz | Cavity=${s.cavityMedianMs}ms(${s.cavityEquivHz}Hz) | Core=${s.glottalCoreAsym}</text>`,
    `<text x="${padL + plotW / 2}" y="${H - 8}" fill="#9fb0c7" font-family="sans-serif" font-size="11" text-anchor="middle">Time t (0 .. ${analysis.durationMs} ms)</text>`,
    `</svg>`,
  ].join("\n");
}

export function formatLagReport(analysis, label = "input.wav") {
  const s = analysis.summary;
  const lines = [
    `=== LAG-RGB 3-Tier 1D Waveform Report (${label}) ===`,
    `Duration            : ${analysis.durationMs} ms (${analysis.nT} frames @ ${analysis.stepMs} ms step)`,
    `Tier 1 (0.25-2.2ms) : Cavity Skeleton Median = ${s.cavityMedianMs} ms (~${s.cavityEquivHz} Hz)`,
    `Tier 2 (2.2-16.0ms) : Fundamental F0 Median  = ${s.medianF0Hz} Hz (T0 = ${s.medianT0Ms} ms, span = ${s.f0SpanSemitones} st)`,
    `       RGB Voice    : Glottal Core Asym (R)  = ${s.glottalCoreAsym} | Voiced Breath Leak (B) = ${s.voicedBreathLeak}`,
    `       Consonants   : Turbulence Cols (B)    = ${(s.turbulenceRatio * 100).toFixed(1)}% | Stop Closures = ${s.closureGaps}`,
    `Tier 3 (110-720ms)  : Cross-Mora Recurrence P90 = ${s.macroRecurrenceP90} | Lung Drop = ${s.lungDropDb} dB`,
  ];
  if (s.flags.length) {
    lines.push(`Diagnostics         : ${s.flags.join(", ")}`);
  } else {
    lines.push(`Diagnostics         : OK (no rigidity / symmetry / flat-wall flags triggered)`);
  }
  return lines.join("\n");
}
