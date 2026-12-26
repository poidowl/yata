/**
 * src/lenses/genesis_vessel.mjs — Genesis v2.8.0-operators Blind Acoustic Operator & GVOX / VoiceLaws Inspector
 *
 * Harvested from poidowl/genesis (`concepts/genesis/operators/inverse.mjs`, `vessel_flow.mjs`,
 * `quickstart/gvox.mjs`). Zero external dependencies. Pure ES Module.
 *
 * Non-veto diagnostic lens:
 *   1. `inspectGenesisOperators(samples, sampleRate)`: recovers spectral tilt alpha,
 *      condensation s, 5-band stochastic share sigma[0..4], 3-formant body, effective
 *      vocal-tract dilation lambdaEst, and phrase-arc tangent flow from raw mono PCM.
 *   2. `inspectGenesisArtifact(input)`: inspects and privacy-audits GVOX v1 QR genome
 *      spells/files, `.vessel.json`, `.voicelaws.json`, `.lawbook.json`, `vessel_flow`,
 *      and `FS01` binary packets without executing untrusted code or retaining raw audio.
 */

import fs from "node:fs";
import zlib from "node:zlib";
import { resampleMono } from "./resample.mjs";

const SR = 48000;
const HOP = 480;
const N_ENV = 129;
const BIN_HZ = 93.75; // 12000 / 128
const DC_CORNER_HZ = 46.875;
const TILT_REF_HZ = 1000.0;
const REF_F0_HZ = 220.0;
const DEFAULT_VOICED_SIGMA = Object.freeze([0.005, 0.015, 0.06, 0.18, 0.35]);
const NEUTRAL_FORMANTS = [484.0, 1590.0, 2720.0];
const TAU = 2.0 * Math.PI;

export const GVOX_MAGIC = "GVOX";
export const GVOX_VERSION = 1;
export const GVOX_QR_MAX_BYTES = 2953;
export const GVOX_PREFIX = "gvox1:";
export const GVOX_ALPHABET =
  "0123456789BCDFGHJKLMNPQRSTVWXYZbcdfghjklmnpqrstvwxyz-_~.!$*+=:@#";

const GVOX_DECODE_MAP = new Int8Array(128).fill(-1);
for (let i = 0; i < 64; i++) GVOX_DECODE_MAP[GVOX_ALPHABET.charCodeAt(i)] = i;

const FORBIDDEN_RAW_AUDIO_KEYS = new Set([
  "pcm",
  "wav",
  "samples",
  "waveform",
  "frames",
  "transcripts",
]);

const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
const roundTo = (x, d) => {
  if (!Number.isFinite(x)) return 0;
  const sc = 10 ** d;
  const v = Math.round(x * sc) / sc;
  return Object.is(v, -0) ? 0 : v;
};

function sampleBinHz(k) {
  return k === 0 ? DC_CORNER_HZ : k * BIN_HZ;
}

function tiltBasisPos(fHz) {
  return -10.0 * Math.log10(Math.max(1e-6, fHz) / TILT_REF_HZ);
}

const ANA_NFFT = 4096;
const ANA_DF = SR / ANA_NFFT; // 11.71875 Hz
const ANA_WIN_LEN = 2048;
const ANA_WIN = new Float64Array(ANA_WIN_LEN);
let ANA_WIN_POW = 0;
for (let n = 0; n < ANA_WIN_LEN; n++) {
  const w = 0.5 - 0.5 * Math.cos((TAU * n) / (ANA_WIN_LEN - 1));
  ANA_WIN[n] = w;
  ANA_WIN_POW += w * w;
}

function fftRadix2(re, im) {
  const N = re.length;
  for (let i = 1, j = 0; i < N; i++) {
    let bit = N >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= N; len <<= 1) {
    const half = len >> 1;
    const ang = -TAU / len;
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    for (let i = 0; i < N; i += len) {
      let uRe = 1.0;
      let uIm = 0.0;
      for (let j = 0; j < half; j++) {
        const a = i + j;
        const b = a + half;
        const tRe = re[b] * uRe - im[b] * uIm;
        const tIm = re[b] * uIm + im[b] * uRe;
        re[b] = re[a] - tRe;
        im[b] = im[a] - tIm;
        re[a] += tRe;
        im[a] += tIm;
        const nr = uRe * wRe - uIm * wIm;
        uIm = uRe * wIm + uIm * wRe;
        uRe = nr;
      }
    }
  }
}

function linearInterp(xs, ys, x) {
  if (!xs.length) return 0;
  if (x <= xs[0]) return ys[0];
  const last = xs.length - 1;
  if (x >= xs[last]) return ys[last];
  let lo = 0;
  let hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= x) lo = mid;
    else hi = mid;
  }
  const span = Math.max(1e-12, xs[hi] - xs[lo]);
  const u = (x - xs[lo]) / span;
  return ys[lo] + u * (ys[hi] - ys[lo]);
}

function estimatePitchAndPeriodicity(samples, center, f0Min = 75.0, f0Max = 720.0) {
  const winLen = 1440; // 30 ms @ 48 kHz
  const start = center - (winLen >> 1);
  const diff = new Float64Array(winLen);
  let energy = 0.0;
  for (let i = 0; i < winLen; i++) {
    const idx = clamp(start + i, 0, samples.length - 1);
    const prev = clamp(start + i - 1, 0, samples.length - 1);
    const w = 0.5 - 0.5 * Math.cos((TAU * i) / (winLen - 1));
    const d = (samples[idx] - 0.97 * samples[prev]) * w;
    diff[i] = d;
    energy += d * d;
  }
  if (energy < 1e-14) return { voiced: false, f0Hz: REF_F0_HZ, periodicity: 0.0 };

  const minLag = Math.max(8, Math.floor(SR / f0Max));
  const maxLag = Math.min(winLen >> 1, Math.ceil(SR / f0Min));
  const nacf = new Float64Array(maxLag + 2);

  for (let lag = minLag - 1; lag <= maxLag + 1; lag++) {
    let num = 0.0;
    let e0 = 0.0;
    let e1 = 0.0;
    const limit = winLen - lag;
    for (let n = 0; n < limit; n++) {
      const a = diff[n];
      const b = diff[n + lag];
      num += a * b;
      e0 += a * a;
      e1 += b * b;
    }
    const den = Math.sqrt(e0 * e1);
    nacf[lag] = den > 1e-16 ? num / den : 0.0;
  }

  const peaks = [];
  let maxPeak = 0.0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    const v = nacf[lag];
    if (v > nacf[lag - 1] && v >= nacf[lag + 1] && v > 0.25) {
      const halfLag = Math.max(minLag - 1, lag >> 1);
      let trough = v;
      for (let k = Math.max(minLag - 1, Math.floor(lag * 0.35)); k <= Math.max(halfLag, lag - 3); k++) {
        if (nacf[k] < trough) trough = nacf[k];
      }
      const prominence = v - trough;
      if (prominence > 0.22) {
        peaks.push({ lag, val: v, prominence });
        if (v > maxPeak) maxPeak = v;
      }
    }
  }
  if (!peaks.length || maxPeak < 0.34) {
    return { voiced: false, f0Hz: REF_F0_HZ, periodicity: Math.max(0, maxPeak) };
  }

  const chosen = peaks.find((p) => p.val >= 0.86 * maxPeak && p.prominence >= 0.26) ?? peaks[0];
  const l = chosen.lag;
  const y1 = nacf[l - 1];
  const y2 = nacf[l];
  const y3 = nacf[l + 1];
  const denom = y1 - 2.0 * y2 + y3;
  const delta = Math.abs(denom) > 1e-12 ? clamp(0.5 * (y1 - y3) / denom, -0.5, 0.5) : 0.0;
  const refinedLag = Math.max(1, l + delta);
  const f0Hz = clamp(SR / refinedLag, f0Min, f0Max);
  return { voiced: true, f0Hz, periodicity: chosen.val };
}

function fitTiltAndGauge129(env129, fLo = 250.0, fHi = 10000.0) {
  const xs = [];
  const ys = [];
  for (let k = 1; k < N_ENV; k++) {
    const f = sampleBinHz(k);
    if (f >= fLo && f <= fHi) {
      xs.push(tiltBasisPos(f));
      ys.push(env129[k]);
    }
  }
  const n = xs.length;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mx += xs[i];
    my += ys[i];
  }
  mx /= n;
  my /= n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx;
    num += dx * (ys[i] - my);
    den += dx * dx;
  }
  const alpha = den > 1e-12 ? num / den : 0.0;
  const c0 = my - alpha * mx;
  const residual = new Float64Array(N_ENV);
  for (let k = 0; k < N_ENV; k++) {
    residual[k] = env129[k] - (alpha * tiltBasisPos(sampleBinHz(k)) + c0);
  }
  return { alpha, c0, residual };
}

function estimateBodyFromResidual129(residual129, condensationS = 1.0) {
  const sm = new Float64Array(N_ENV);
  sm[0] = 0.7 * residual129[0] + 0.3 * residual129[1];
  sm[N_ENV - 1] = 0.3 * residual129[N_ENV - 2] + 0.7 * residual129[N_ENV - 1];
  for (let k = 1; k < N_ENV - 1; k++) {
    sm[k] = 0.25 * residual129[k - 1] + 0.5 * residual129[k] + 0.25 * residual129[k + 1];
  }

  const peaks = [];
  for (let k = 1; k <= 52; k++) {
    if (sm[k] > sm[k - 1] && sm[k] >= sm[k + 1]) {
      const y1 = sm[k - 1];
      const y2 = sm[k];
      const y3 = sm[k + 1];
      const denom = y1 - 2.0 * y2 + y3;
      const delta = Math.abs(denom) > 1e-12 ? clamp(0.5 * (y1 - y3) / denom, -0.5, 0.5) : 0.0;
      const hz = (k + delta) * BIN_HZ;
      if (hz >= 165.0 && hz <= 4700.0) peaks.push({ hz, db: y2 });
    }
  }

  let f1 = 500.0;
  let f2 = 1500.0;
  let f3 = 2500.0;
  if (peaks.length >= 3) {
    let bestScore = -1e9;
    for (let i = 0; i < peaks.length - 2; i++) {
      const p1 = peaks[i];
      if (p1.hz < 165 || p1.hz > 1180) continue;
      for (let j = i + 1; j < peaks.length - 1; j++) {
        const p2 = peaks[j];
        if (p2.hz < 650 || p2.hz > 3250 || p2.hz - p1.hz < 250) continue;
        for (let k = j + 1; k < peaks.length; k++) {
          const p3 = peaks[k];
          if (p3.hz < 1750 || p3.hz > 4450 || p3.hz - p2.hz < 360) continue;
          const lowBias = -0.0022 * (p1.hz + 0.5 * p2.hz + 0.25 * p3.hz);
          const score = p1.db + p2.db + 0.85 * p3.db + lowBias;
          if (score > bestScore) {
            bestScore = score;
            f1 = p1.hz;
            f2 = p2.hz;
            f3 = p3.hz;
          }
        }
      }
    }
  } else if (peaks.length === 2) {
    f1 = clamp(peaks[0].hz, 220, 1100);
    f2 = clamp(peaks[1].hz, f1 + 350, 3200);
    f3 = clamp(f2 * 1.45, 2000, 4200);
  } else if (peaks.length === 1) {
    f1 = clamp(peaks[0].hz, 250, 1000);
    f2 = clamp(f1 * 2.8, 900, 3000);
    f3 = clamp(f1 * 4.7, 2000, 4200);
  }

  const lowMurmur = 0.5 * (sm[2] + sm[3]);
  const midValley = Math.min(sm[12], sm[13], sm[14], sm[15]);
  const nasal = clamp((lowMurmur - midValley - 6.0) / 18.0, 0.0, 1.0);

  let hiSum = 0;
  let hiWeighted = 0;
  let loSum = 0;
  for (let k = 3; k <= 26; k++) loSum += Math.pow(10.0, 0.1 * sm[k]);
  for (let k = 27; k <= 106; k++) {
    const p = Math.pow(10.0, 0.1 * sm[k]);
    hiSum += p;
    hiWeighted += p * k * BIN_HZ;
  }
  const hiRatioDb = 10.0 * Math.log10(Math.max(1e-12, hiSum) / Math.max(1e-12, loSum));
  const constr = clamp((1.0 - condensationS) * 0.55 + clamp((hiRatioDb + 8.0) / 22.0, 0.0, 0.65), 0.0, 1.0);
  const hiCentroid = hiSum > 1e-12 ? hiWeighted / hiSum : 4000.0;
  const place = clamp((hiCentroid - 2500.0) / 4800.0, 0.0, 1.0);

  return [
    clamp(f1, 200.0, 1300.0),
    clamp(f2, 650.0, 3600.0),
    clamp(f3, 1700.0, 4600.0),
    nasal,
    constr,
    place,
  ];
}

export function inspectGenesisOperators(samples, sampleRate = SR, opts = {}) {
  const pcm48 = resampleMono(samples, sampleRate, SR);
  const totalHops = Math.floor(pcm48.length / HOP);
  if (totalHops < 2) {
    return {
      schema: "yata-genesis-ops/1",
      hopsSampled: 0,
      activeHops: 0,
      voicedHops: 0,
      voicedFraction: 0,
      alpha: 0,
      c0: 0,
      condensationS: 0,
      meanVoicedF0Hz: 0,
      meanLevelDb: -90,
      sigma: [1, 1, 1, 1, 1],
      formantsHz: [0, 0, 0],
      nasal: 0,
      constr: 0,
      place: 0,
      lambdaEst: 1,
      flow: { pitchSlopeSt: 0, pitchBowSt: 0, alphaDrift: 0 },
    };
  }

  const silenceDb = opts.silenceDb ?? -66.0;
  const activeCenters = [];
  for (let i = 0; i < totalHops; i++) {
    const start = i * HOP;
    let sq = 0;
    for (let k = 0; k < HOP; k++) {
      const v = pcm48[start + k];
      sq += v * v;
    }
    const db = 10.0 * Math.log10(Math.max(1e-16, sq / HOP));
    if (db > silenceDb) activeCenters.push(start + (HOP >> 1));
  }

  if (!activeCenters.length) {
    return {
      schema: "yata-genesis-ops/1",
      hopsSampled: 0,
      activeHops: 0,
      voicedHops: 0,
      voicedFraction: 0,
      alpha: 0,
      c0: 0,
      condensationS: 0,
      meanVoicedF0Hz: 0,
      meanLevelDb: -90,
      sigma: [1, 1, 1, 1, 1],
      formantsHz: [0, 0, 0],
      nasal: 0,
      constr: 0,
      place: 0,
      lambdaEst: 1,
      flow: { pitchSlopeSt: 0, pitchBowSt: 0, alphaDrift: 0 },
    };
  }

  const maxHops = Math.max(4, opts.maxHops ?? 64);
  const picked = [];
  if (activeCenters.length <= maxHops) {
    for (const c of activeCenters) picked.push(c);
  } else {
    for (let j = 0; j < maxHops; j++) {
      picked.push(activeCenters[Math.round((j * (activeCenters.length - 1)) / (maxHops - 1))]);
    }
  }

  const re = new Float64Array(ANA_NFFT);
  const im = new Float64Array(ANA_NFFT);
  const half = ANA_NFFT >> 1;
  const psd = new Float64Array(half + 1);
  const norm = 2.0 / (SR * ANA_WIN_POW);
  const max12kBin = Math.min(half, Math.floor(12000.0 / ANA_DF));
  const env129 = new Float64Array(N_ENV);
  const baseVoiceNoise = 0.5 * (DEFAULT_VOICED_SIGMA[0] + DEFAULT_VOICED_SIGMA[1]);

  const rows = [];
  for (const center of picked) {
    re.fill(0);
    im.fill(0);
    const winStart = center - (ANA_WIN_LEN >> 1);
    for (let n = 0; n < ANA_WIN_LEN; n++) {
      const idx = clamp(winStart + n, 0, pcm48.length - 1);
      re[n] = pcm48[idx] * ANA_WIN[n];
    }
    fftRadix2(re, im);
    let inBandMeanSq = 0;
    for (let k = 0; k <= half; k++) {
      const p = (re[k] * re[k] + im[k] * im[k]) * (k === 0 || k === half ? 0.5 * norm : norm);
      psd[k] = p;
      if (k <= max12kBin) inBandMeanSq += p * ANA_DF;
    }
    const levelDb = 10.0 * Math.log10(Math.max(1e-16, inBandMeanSq));
    if (levelDb <= silenceDb) continue;

    const pitch = estimatePitchAndPeriodicity(pcm48, center, opts.f0Min ?? 75.0, opts.f0Max ?? 720.0);
    const sigma = [1, 1, 1, 1, 1];

    if (pitch.voiced) {
      const f0 = pitch.f0Hz;
      const maxHarm = Math.min(48, Math.floor(11950.0 / f0));
      const cellFreqs = [];
      const cellDb = [];
      const bandCellSum = [0, 0, 0, 0, 0];
      const bandPeakSum = [0, 0, 0, 0, 0];
      const bandValleySum = [0, 0, 0, 0, 0];
      const bandCounts = [0, 0, 0, 0, 0];

      for (let m = 1; m <= maxHarm; m++) {
        const fc = m * f0;
        const bLo = Math.max(1, Math.round((fc - 0.5 * f0) / ANA_DF));
        const bHi = Math.min(half, Math.round((fc + 0.5 * f0) / ANA_DF));
        let cellPow = 0;
        for (let b = bLo; b <= bHi; b++) cellPow += psd[b] * ANA_DF;
        const cellDensity = cellPow / Math.max(ANA_DF, (bHi - bLo + 1) * ANA_DF);
        cellFreqs.push(fc);
        cellDb.push(10.0 * Math.log10(Math.max(1e-20, cellDensity)));

        const pkBin = clamp(Math.round(fc / ANA_DF), 1, half - 1);
        const pkDensity = (psd[pkBin - 1] + psd[pkBin] + psd[pkBin + 1]) / 3.0;
        const valCenter = (m + 0.5) * f0;
        if (valCenter < 11950.0) {
          const vBin = clamp(Math.round(valCenter / ANA_DF), 1, half - 1);
          const valDensity = (psd[vBin - 1] + psd[vBin] + psd[vBin + 1]) / 3.0;
          const bandIdx = clamp(Math.round(fc / 3000.0), 0, 4);
          bandCellSum[bandIdx] += cellDensity;
          bandPeakSum[bandIdx] += pkDensity;
          bandValleySum[bandIdx] += valDensity;
          bandCounts[bandIdx]++;
        }
      }

      const lowPeak = bandPeakSum[0] + bandPeakSum[1];
      const lowValley = bandValleySum[0] + bandValleySum[1];
      const combContrast = lowValley > 1e-20 ? lowPeak / lowValley : 1.0;
      if (combContrast < 2.40) {
        pitch.voiced = false;
      } else {
        for (let f = (maxHarm + 1) * f0; f <= 12000.0; f += Math.max(250.0, f0)) {
          const bLo = Math.max(1, Math.round((f - 150.0) / ANA_DF));
          const bHi = Math.min(half, Math.round((f + 150.0) / ANA_DF));
          let sumD = 0;
          for (let b = bLo; b <= bHi; b++) sumD += psd[b];
          cellFreqs.push(Math.min(12000.0, f));
          cellDb.push(10.0 * Math.log10(Math.max(1e-20, sumD / Math.max(1, bHi - bLo + 1))));
        }
        for (let k = 0; k < N_ENV; k++) env129[k] = linearInterp(cellFreqs, cellDb, sampleBinHz(k));

        let lastValid = clamp(1.0 - pitch.periodicity, 0.005, 0.95);
        for (let j = 0; j < 5; j++) {
          if (bandCounts[j] > 0 && bandCellSum[j] > 1e-20) {
            const est = clamp(bandValleySum[j] / bandCellSum[j] - 0.002, 0.003, 1.0);
            sigma[j] = est;
            lastValid = est;
          } else {
            sigma[j] = clamp(Math.max(lastValid, DEFAULT_VOICED_SIGMA[j]), 0.005, 1.0);
          }
        }
        if (0.5 * (sigma[0] + sigma[1]) > 0.88) {
          pitch.voiced = false;
          for (let j = 0; j < 5; j++) sigma[j] = 1.0;
        }
      }
    }

    if (!pitch.voiced) {
      const halfSpan = Math.max(3, Math.round(160.0 / ANA_DF));
      for (let k = 0; k < N_ENV; k++) {
        const centerBin = clamp(Math.round(sampleBinHz(k) / ANA_DF), 1, half);
        const bLo = Math.max(1, centerBin - halfSpan);
        const bHi = Math.min(half, centerBin + halfSpan);
        let wSum = 0;
        let pSum = 0;
        for (let b = bLo; b <= bHi; b++) {
          const w = 1.0 - Math.abs(b - centerBin) / (halfSpan + 1);
          pSum += w * psd[b];
          wSum += w;
        }
        env129[k] = 10.0 * Math.log10(Math.max(1e-20, pSum / Math.max(1e-12, wSum)));
      }
      for (let j = 0; j < 5; j++) sigma[j] = 1.0;
    }

    const { alpha, c0, residual } = fitTiltAndGauge129(env129, pitch.voiced ? 200.0 : 250.0, pitch.voiced ? 4500.0 : 10000.0);
    const lowNoise = 0.5 * (sigma[0] + sigma[1]);
    const condensationS = pitch.voiced
      ? clamp((1.0 - lowNoise) / Math.max(1e-6, 1.0 - baseVoiceNoise), 0.0, 1.0)
      : 0.0;
    const body = estimateBodyFromResidual129(residual, condensationS);

    rows.push({
      voiced: pitch.voiced,
      f0Hz: pitch.voiced ? pitch.f0Hz : 0,
      st: pitch.voiced ? 12.0 * Math.log2(pitch.f0Hz / REF_F0_HZ) : 0,
      alpha,
      c0,
      levelDb,
      condensationS,
      sigma,
      body,
    });
  }

  if (!rows.length) {
    return {
      schema: "yata-genesis-ops/1",
      hopsSampled: picked.length,
      activeHops: 0,
      voicedHops: 0,
      voicedFraction: 0,
      alpha: 0,
      c0: 0,
      condensationS: 0,
      meanVoicedF0Hz: 0,
      meanLevelDb: -90,
      sigma: [1, 1, 1, 1, 1],
      formantsHz: [0, 0, 0],
      nasal: 0,
      constr: 0,
      place: 0,
      lambdaEst: 1,
      flow: { pitchSlopeSt: 0, pitchBowSt: 0, alphaDrift: 0 },
    };
  }

  const voiced = rows.filter((r) => r.voiced);
  const bodySrc = voiced.length ? voiced : rows;
  const mean = (arr, fn) => arr.reduce((s, x) => s + fn(x), 0) / arr.length;
  const meanF1 = mean(bodySrc, (r) => r.body[0]);
  const meanF2 = mean(bodySrc, (r) => r.body[1]);
  const meanF3 = mean(bodySrc, (r) => r.body[2]);
  const lambdaEst =
    (meanF1 / NEUTRAL_FORMANTS[0] + meanF2 / NEUTRAL_FORMANTS[1] + meanF3 / NEUTRAL_FORMANTS[2]) / 3.0;

  let alphaDrift = 0;
  if (rows.length >= 4) {
    const mid = rows.length >> 1;
    alphaDrift = mean(rows.slice(mid), (r) => r.alpha) - mean(rows.slice(0, mid), (r) => r.alpha);
  }
  let pitchSlopeSt = 0;
  let pitchBowSt = 0;
  if (voiced.length >= 4) {
    const stMean = mean(voiced, (r) => r.st);
    const nV = voiced.length;
    let num = 0;
    let den = 0;
    const midVals = [];
    const edgeVals = [];
    for (let i = 0; i < nV; i++) {
      const u = nV > 1 ? i / (nV - 1) - 0.5 : 0;
      num += u * (voiced[i].st - stMean);
      den += u * u;
      if (i >= nV * 0.25 && i <= nV * 0.75) midVals.push(voiced[i].st);
      else edgeVals.push(voiced[i].st);
    }
    pitchSlopeSt = den > 1e-12 ? num / den : 0;
    if (midVals.length && edgeVals.length) {
      pitchBowSt = mean(midVals, (x) => x) - mean(edgeVals, (x) => x);
    }
  }

  return {
    schema: "yata-genesis-ops/1",
    hopsSampled: picked.length,
    activeHops: rows.length,
    voicedHops: voiced.length,
    voicedFraction: roundTo(voiced.length / rows.length, 3),
    alpha: roundTo(mean(rows, (r) => r.alpha), 3),
    c0: roundTo(mean(rows, (r) => r.c0), 2),
    condensationS: roundTo(mean(rows, (r) => r.condensationS), 3),
    meanVoicedF0Hz: voiced.length ? roundTo(mean(voiced, (r) => r.f0Hz), 1) : 0,
    meanLevelDb: roundTo(mean(rows, (r) => r.levelDb), 2),
    sigma: [0, 1, 2, 3, 4].map((j) => roundTo(mean(rows, (r) => r.sigma[j]), 3)),
    formantsHz: [roundTo(meanF1, 1), roundTo(meanF2, 1), roundTo(meanF3, 1)],
    nasal: roundTo(mean(bodySrc, (r) => r.body[3]), 3),
    constr: roundTo(mean(bodySrc, (r) => r.body[4]), 3),
    place: roundTo(mean(bodySrc, (r) => r.body[5]), 3),
    lambdaEst: roundTo(lambdaEst, 3),
    flow: {
      pitchSlopeSt: roundTo(pitchSlopeSt, 2),
      pitchBowSt: roundTo(pitchBowSt, 2),
      alphaDrift: roundTo(alphaDrift, 3),
    },
  };
}

export function isGvoxSpell(s) {
  return typeof s === "string" && s.trim().startsWith(GVOX_PREFIX);
}

export function encodeGvoxSpell(bytes) {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = GVOX_PREFIX;
  for (let i = 0; i < u.length; i += 3) {
    const b0 = u[i];
    const has1 = i + 1 < u.length;
    const has2 = i + 2 < u.length;
    const b1 = has1 ? u[i + 1] : 0;
    const b2 = has2 ? u[i + 2] : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += GVOX_ALPHABET[(triple >>> 18) & 63];
    out += GVOX_ALPHABET[(triple >>> 12) & 63];
    if (has1) out += GVOX_ALPHABET[(triple >>> 6) & 63];
    if (has2) out += GVOX_ALPHABET[triple & 63];
  }
  return out;
}

export function decodeGvoxSpell(spell) {
  const clean = String(spell ?? "").replace(/\s+/g, "");
  if (!clean.startsWith(GVOX_PREFIX)) {
    throw new Error(`Invalid GVOX spell prefix (expected "${GVOX_PREFIX}")`);
  }
  const body = clean.slice(GVOX_PREFIX.length);
  if (body.length % 4 === 1) throw new Error("Invalid GVOX spell length");
  const outLen = Math.floor((body.length * 3) / 4);
  const out = new Uint8Array(outLen);
  let oi = 0;
  for (let i = 0; i < body.length; i += 4) {
    const c0 = body.charCodeAt(i);
    const c1 = body.charCodeAt(i + 1);
    const v0 = c0 < 128 ? GVOX_DECODE_MAP[c0] : -1;
    const v1 = c1 < 128 ? GVOX_DECODE_MAP[c1] : -1;
    if (v0 < 0 || v1 < 0) throw new Error("Invalid character in GVOX spell");
    const has2 = i + 2 < body.length;
    const has3 = i + 3 < body.length;
    const v2 = has2 ? GVOX_DECODE_MAP[body.charCodeAt(i + 2)] : 0;
    const v3 = has3 ? GVOX_DECODE_MAP[body.charCodeAt(i + 3)] : 0;
    if ((has2 && v2 < 0) || (has3 && v3 < 0)) throw new Error("Invalid character in GVOX spell");
    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[oi++] = (triple >>> 16) & 255;
    if (has2 && oi < outLen) out[oi++] = (triple >>> 8) & 255;
    if (has3 && oi < outLen) out[oi++] = triple & 255;
  }
  return out;
}

class GvoxReader {
  constructor(bytes) {
    this.u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    this.pos = 0;
  }
  readU8() {
    if (this.pos >= this.u8.length) throw new Error("GVOX truncated (u8)");
    return this.u8[this.pos++];
  }
  readI8() {
    const v = this.readU8();
    return v >= 128 ? v - 256 : v;
  }
  readU16() {
    const lo = this.readU8();
    const hi = this.readU8();
    return lo | (hi << 8);
  }
  readI16() {
    const v = this.readU16();
    return v >= 32768 ? v - 65536 : v;
  }
  readStr() {
    const n = this.readU8();
    if (this.pos + n > this.u8.length) throw new Error("GVOX truncated (str)");
    const s = Buffer.from(this.u8.subarray(this.pos, this.pos + n)).toString("utf8");
    this.pos += n;
    return s;
  }
}

function skipKeyTable(rd) {
  const count = rd.readU8();
  const byteLen = rd.readU16();
  if (rd.pos + byteLen > rd.u8.length) throw new Error("GVOX truncated (key table)");
  rd.pos += byteLen;
  return count;
}

function inspectGvoxBytes(bytes, sourceLabel = "gvox") {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const errors = [];
  if (u.length < 10) errors.push("Too short for GVOX header");
  else if (u[0] !== 71 || u[1] !== 86 || u[2] !== 79 || u[3] !== 88) errors.push("Bad GVOX magic");
  else if (u[4] !== GVOX_VERSION) errors.push(`Unsupported GVOX version ${u[4]}`);

  if (errors.length) {
    return { kind: "gvox", ok: false, source: sourceLabel, byteLength: u.length, errors };
  }

  const expectedRawLen = u[6] | (u[7] << 8);
  let raw;
  try {
    raw = zlib.inflateRawSync(u.subarray(8));
  } catch (err) {
    return { kind: "gvox", ok: false, source: sourceLabel, byteLength: u.length, errors: [`Inflate failed: ${err.message}`] };
  }
  if (raw.length !== expectedRawLen) {
    errors.push(`Inflated length mismatch (${raw.length} != ${expectedRawLen})`);
  }

  const spell = encodeGvoxSpell(u);
  const zeroVowelsInSpellBody = !/[AEIOUaeiou]/.test(spell.slice(GVOX_PREFIX.length));
  if (!zeroVowelsInSpellBody) errors.push("Spell body unexpectedly contains vowels");

  let header = null;
  let vessel = null;
  let counts = {};
  try {
    const rd = new GvoxReader(raw);
    const version = rd.readU8();
    const qStep = rd.readU8();
    const rank = rd.readU8();
    const effRank = rd.readU8();
    const meanDctK = rd.readU8();
    const basisDctK = rd.readU8();
    const effScale = rd.readU8() / 10;
    const apStep = rd.readU8() / 100;
    const nStopK = rd.readU8();
    const stopKnots = Array.from({ length: nStopK }, () => rd.readU8());
    const name = rd.readStr();
    const synthSec = rd.readU16();
    const uBase = rd.readU8();
    const uShort = rd.readU8();
    const uLong = rd.readU8();
    const pBaseQ = [rd.readI16(), rd.readI16()];
    const v31 = Array.from({ length: 31 }, () => rd.readI16() / 1000);
    // Advance past meanDctQ, basisDctQ, scalesQ to read key counts cleanly if full payload present
    rd.pos += meanDctK + rank * basisDctK + rank * 2;
    header = { version, name, synthSec, rank, effRank, qStep, meanDctK, basisDctK, effScale, apStep, stopKnots, uBase, uShort, uLong, pBase: [pBaseQ[0] / 100, pBaseQ[1] / 100] };
    vessel = {
      lambda: roundTo(v31[0], 4),
      dAlpha: roundTo(v31[1], 4),
      c0: roundTo(v31[2], 4),
      depthScale: roundTo(v31[16], 4),
      pitchRangeScale: roundTo(v31[17], 4),
      pitchMeanSt: roundTo(v31[18], 4),
      slopeSt: roundTo(v31[19], 4),
      bowSt: roundTo(v31[20], 4),
      endingSt: roundTo(v31[21], 4),
      logSpeed: roundTo(v31[24], 4),
    };
    if (rd.pos + 3 <= rd.u8.length) {
      const nT = skipKeyTable(rd);
      counts.targets = nT;
      rd.pos += nT + 3 * nT * rank + 3 * nT + Math.ceil((nT * 15) / 2);
      if (rd.pos + 3 <= rd.u8.length) {
        const nE = skipKeyTable(rd);
        counts.effects = nE;
        rd.pos += nE + nE * effRank + nE * 5 + nE;
      }
      if (rd.pos + 3 <= rd.u8.length) {
        const nS = skipKeyTable(rd);
        counts.stops = nS;
        rd.pos += nS * 2 + nStopK * (nS * rank + nS) + Math.ceil((nS * nStopK * 5) / 2);
      }
      if (rd.pos + 3 <= rd.u8.length) {
        const nEd = skipKeyTable(rd);
        counts.edges = nEd;
        rd.pos += nEd + nEd * 7;
      }
      if (rd.pos + 3 <= rd.u8.length) {
        const nM = skipKeyTable(rd);
        counts.memory = nM;
        rd.pos += nM * 7;
      }
      if (rd.pos + 3 <= rd.u8.length) {
        const nUE = skipKeyTable(rd);
        counts.uEffects = nUE;
        rd.pos += nUE;
      }
      if (rd.pos + 3 <= rd.u8.length) {
        const nMo = skipKeyTable(rd);
        counts.modes = nMo;
        rd.pos += nMo * 26;
      }
      if (rd.pos + 3 <= rd.u8.length) {
        const nInf = skipKeyTable(rd);
        counts.inflections = nInf;
        rd.pos += nInf * 7;
      }
      if (rd.pos + 3 <= rd.u8.length) {
        const nVar = skipKeyTable(rd);
        counts.variants = nVar;
      }
    }
  } catch (err) {
    errors.push(`Payload parse error: ${err.message}`);
  }

  return {
    kind: "gvox",
    ok: errors.length === 0 && u.length <= GVOX_QR_MAX_BYTES,
    source: sourceLabel,
    byteLength: u.length,
    rawByteLength: raw.length,
    spellLength: spell.length,
    fitsSingleQr: u.length <= GVOX_QR_MAX_BYTES,
    qrMaxBytes: GVOX_QR_MAX_BYTES,
    zeroVowelsInSpellBody,
    rawAudioBytes: 0,
    header,
    vessel,
    counts,
    errors,
  };
}

function scanJsonAudit(obj, pathPrefix = "", state = { forbiddenKeys: [], nonFinitePaths: [] }) {
  if (obj === null || obj === undefined) return state;
  if (typeof obj === "number") {
    if (!Number.isFinite(obj)) state.nonFinitePaths.push(pathPrefix || "<root>");
    return state;
  }
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      scanJsonAudit(obj[i], `${pathPrefix}[${i}]`, state);
    }
    return state;
  }
  if (typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) {
      const next = pathPrefix ? `${pathPrefix}.${k}` : k;
      if (FORBIDDEN_RAW_AUDIO_KEYS.has(k.toLowerCase())) state.forbiddenKeys.push(next);
      scanJsonAudit(v, next, state);
    }
  }
  return state;
}

function inspectGenesisJson(obj, sourceLabel = "json") {
  const audit = scanJsonAudit(obj);
  const errors = [];
  if (audit.forbiddenKeys.length) errors.push(`Forbidden raw-audio keys: ${audit.forbiddenKeys.slice(0, 6).join(", ")}`);
  if (audit.nonFinitePaths.length) errors.push(`Non-finite numbers: ${audit.nonFinitePaths.slice(0, 6).join(", ")}`);

  const schema = obj?.schema || obj?.meta?.schema || null;
  let kind = "genesis_json";
  if (schema === "genesis.vessel.v1" || (obj?.S && obj?.P && obj?.U && obj?.A && !obj?.A?.targets)) {
    kind = "vessel";
  } else if (schema === "genesis.vessel_flow.v1") {
    kind = "vessel_flow";
  } else if (obj?.U && obj?.A?.targets && obj?.P) {
    kind = "voicelaws";
  } else if (Array.isArray(obj?.rules)) {
    kind = "lawbook";
  }

  const summary = {
    schema,
    name: obj?.name ?? obj?.meta?.voice ?? null,
  };
  if (kind === "vessel") {
    summary.lambda = obj.S?.lambda ?? 1;
    summary.dAlpha = obj.S?.dAlpha ?? 0;
    summary.pitchMeanSt = obj.P?.pitchMeanSt ?? 0;
    summary.bowSt = obj.P?.bowSt ?? 0;
  } else if (kind === "voicelaws") {
    summary.targets = Object.keys(obj.A.targets || {}).length;
    summary.effects = Object.keys(obj.A.effects || {}).length;
    summary.stops = Object.keys(obj.A.stops || {}).length;
    summary.modes = Object.keys(obj.P.modes || {}).length;
    summary.syntheticTrainingSeconds = obj.meta?.syntheticTrainingSeconds ?? 0;
  } else if (kind === "lawbook") {
    summary.rules = obj.rules.length;
    summary.domain = obj.domain ?? null;
  }

  return {
    kind,
    ok: errors.length === 0,
    source: sourceLabel,
    rawAudioBytes: audit.forbiddenKeys.length ? null : 0,
    forbiddenKeys: audit.forbiddenKeys,
    nonFinitePaths: audit.nonFinitePaths,
    summary,
    errors,
  };
}

function inspectFs01Buffer(buf, sourceLabel = "fs01") {
  const u = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const errors = [];
  if (u.length < 16 || u.toString("ascii", 0, 4) !== "FS01") {
    return { kind: "fs01", ok: false, source: sourceLabel, errors: ["Invalid FS01 magic"] };
  }
  const sampleRate = u.readUInt32LE(4);
  const totalSamples = u.readUInt32LE(8);
  const frameCount = u.readUInt32LE(12);
  if (u.length !== 16 + 132 * frameCount) {
    errors.push(`Byte length mismatch (${u.length} != ${16 + 132 * frameCount})`);
  }
  let harmonicActiveSlots = 0;
  let residualActiveSlots = 0;
  const totalHarm = frameCount * 24;
  const totalRes = frameCount * 36;
  for (let f = 0; f < frameCount; f++) {
    const off = 16 + f * 132;
    if (off + 132 > u.length) break;
    for (let h = 0; h < 24; h++) if (u[off + h * 4 + 2] > 0) harmonicActiveSlots++;
    for (let b = 0; b < 36; b++) if (u[off + 96 + b] > 0) residualActiveSlots++;
  }
  return {
    kind: "fs01",
    ok: errors.length === 0,
    source: sourceLabel,
    sampleRate,
    totalSamples,
    frameCount,
    durationSec: sampleRate > 0 ? roundTo(totalSamples / sampleRate, 3) : 0,
    harmonicFillRatio: totalHarm > 0 ? roundTo(harmonicActiveSlots / totalHarm, 3) : 0,
    residualFillRatio: totalRes > 0 ? roundTo(residualActiveSlots / totalRes, 3) : 0,
    errors,
  };
}

export function inspectGenesisArtifact(input) {
  if (input instanceof Uint8Array || Buffer.isBuffer(input)) {
    const b = Buffer.from(input);
    if (b.length >= 4 && b.toString("ascii", 0, 4) === "FS01") return inspectFs01Buffer(b, "<buffer>");
    if (b.length >= 4 && b.toString("ascii", 0, 4) === "GVOX") return inspectGvoxBytes(b, "<buffer>");
    const txt = b.toString("utf8").trim();
    if (isGvoxSpell(txt)) return inspectGvoxBytes(decodeGvoxSpell(txt), "<buffer>");
    return { kind: "unknown", ok: false, source: "<buffer>", errors: ["Unrecognized Genesis binary format"] };
  }
  if (input && typeof input === "object") {
    return inspectGenesisJson(input, "<object>");
  }
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (isGvoxSpell(trimmed)) {
      return inspectGvoxBytes(decodeGvoxSpell(trimmed), "<spell>");
    }
    if (fs.existsSync(trimmed)) {
      const buf = fs.readFileSync(trimmed);
      if (buf.length >= 4 && buf.toString("ascii", 0, 4) === "FS01") return inspectFs01Buffer(buf, trimmed);
      if (buf.length >= 4 && buf.toString("ascii", 0, 4) === "GVOX") return inspectGvoxBytes(buf, trimmed);
      const txt = buf.toString("utf8").trim();
      if (isGvoxSpell(txt)) return inspectGvoxBytes(decodeGvoxSpell(txt), trimmed);
      try {
        return inspectGenesisJson(JSON.parse(txt), trimmed);
      } catch (err) {
        return { kind: "unknown", ok: false, source: trimmed, errors: [`Invalid JSON/GVOX/FS01: ${err.message}`] };
      }
    }
    return { kind: "missing", ok: false, source: trimmed, errors: ["File not found or invalid GVOX spell"] };
  }
  return { kind: "unknown", ok: false, source: String(input), errors: ["Unsupported artifact input"] };
}

export function formatGenesisArtifactForLLM(info) {
  if (!info || typeof info !== "object") return "[GENESIS ARTIFACT] invalid";
  const status = info.ok ? "OK" : "FAIL";
  const lines = [`=== GENESIS ARTIFACT [${info.kind}] ${status} ===`];
  if (info.kind === "gvox") {
    lines.push(
      `GVOX: name=${info.header?.name ?? "?"} bytes=${info.byteLength}/${info.qrMaxBytes} (${info.fitsSingleQr ? "fits-QR" : "over-QR"}) raw=${info.rawByteLength ?? "?"}B spell=${info.spellLength ?? "?"}ch zeroVowels=${info.zeroVowelsInSpellBody} rawAudio=0B`
    );
    if (info.vessel) {
      lines.push(
        `VESSEL: lambda=${info.vessel.lambda} dAlpha=${info.vessel.dAlpha} F0shift=${info.vessel.pitchMeanSt}st bow=${info.vessel.bowSt}st speed=${info.vessel.logSpeed}`
      );
    }
    const c = info.counts || {};
    const cStr = Object.entries(c).map(([k, v]) => `${k}=${v}`).join(" ");
    if (cStr) lines.push(`TABLES: ${cStr}`);
  } else if (info.kind === "fs01") {
    lines.push(
      `FS01: ${info.frameCount}fr (${info.durationSec}s @ ${info.sampleRate}Hz) harmFill=${info.harmonicFillRatio} resFill=${info.residualFillRatio}`
    );
  } else if (info.summary) {
    const s = Object.entries(info.summary)
      .filter(([, v]) => v !== null && v !== undefined)
      .map(([k, v]) => `${k}=${v}`)
      .join(" ");
    lines.push(`INFO: ${s} rawAudio=${info.rawAudioBytes ?? "?"}B`);
  }
  if (info.errors?.length) lines.push(`ERRORS: ${info.errors.join(" | ")}`);
  return lines.join("\n");
}
