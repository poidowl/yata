/**
 * src/lenses/vowel_svd_flight.mjs — Pure-JS "Flight" 28-Band Voiced Spectral SVD & Anti-Drunk Vowel Sobriety
 *
 * Harvested from poidowl/TTS-LABO (zero-dependency pure JS).
 * Non-veto diagnostic lens:
 *   1. Continuous glottal-phase cycle warping (`cycles = cumsum(f0 / sr)`) + 4-cycle
 *      (1024-pt) Hann-windowed harmonic extraction at bins 4, 8, ..., 4*K.
 *   2. F0-synchronous Gaussian harmonic liftering (`tractSvd90`) separating vocal-tract
 *      multi-axis motion from pitch-harmonic grid ripple.
 *   3. `measureVowelSobriety`: flags narrow mid-band pharyngeal honk and unstable F1/F2 slur.
 */

import { resampleMono } from "./resample.mjs";

const N_BANDS = 28;
const DB_FLOOR = -95.0;
const DB_STEP = 0.5;

export function hzToErbFlight(f) {
  return 21.4 * Math.log10(1.0 + 0.00437 * Math.max(1.0, f));
}

export function erbToHzFlight(e) {
  return (Math.pow(10.0, e / 21.4) - 1.0) / 0.00437;
}

const ERB_MIN = hzToErbFlight(70.0);
const ERB_MAX = hzToErbFlight(10800.0);
export const VOICED_ERB_GRID = new Float64Array(N_BANDS);
export const VOICED_HZ_GRID = new Float64Array(N_BANDS);
for (let i = 0; i < N_BANDS; i++) {
  VOICED_ERB_GRID[i] = ERB_MIN + (ERB_MAX - ERB_MIN) * (i / (N_BANDS - 1));
  VOICED_HZ_GRID[i] = erbToHzFlight(VOICED_ERB_GRID[i]);
}

const HANN_1024 = new Float64Array(1024);
let HANN_1024_SUM = 0.0;
for (let i = 0; i < 1024; i++) {
  const w = 0.5 - 0.5 * Math.cos((2.0 * Math.PI * i) / 1023);
  HANN_1024[i] = w;
  HANN_1024_SUM += w;
}

function fftRadix2Dir(re, im, inverse = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2.0 : -2.0) * Math.PI) / len;
    const wlenRe = Math.cos(ang);
    const wlenIm = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let wRe = 1.0;
      let wIm = 0.0;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
        const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nwRe = wRe * wlenRe - wIm * wlenIm;
        wIm = wRe * wlenIm + wIm * wlenRe;
        wRe = nwRe;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) {
      re[i] /= n;
      im[i] /= n;
    }
  }
}

function interpPiecewiseLinear(xs, ys, grid) {
  const out = new Float64Array(grid.length);
  const m = xs.length;
  if (m === 0) {
    out.fill(DB_FLOOR);
    return out;
  }
  if (m === 1) {
    out.fill(ys[0]);
    return out;
  }
  let p = 0;
  for (let i = 0; i < grid.length; i++) {
    const g = grid[i];
    if (g <= xs[0]) out[i] = ys[0];
    else if (g >= xs[m - 1]) out[i] = ys[m - 1];
    else {
      while (p + 1 < m - 1 && xs[p + 1] < g) p++;
      const span = Math.max(1e-9, xs[p + 1] - xs[p]);
      const u = (g - xs[p]) / span;
      out[i] = ys[p] * (1.0 - u) + ys[p + 1] * u;
    }
  }
  return out;
}

function quantize05Db(db) {
  const q = Math.round((db - DB_FLOOR) / DB_STEP);
  const qc = q < 0 ? 0 : q > 255 ? 255 : q;
  return DB_FLOOR + qc * DB_STEP;
}

export function jacobiEigenSymmetric(mat, n) {
  const A = Float64Array.from(mat);
  const maxSweeps = 64;
  const eps = 1e-13;

  for (let sweep = 0; sweep < maxSweeps; sweep++) {
    let maxOff = 0.0;
    for (let p = 0; p < n - 1; p++) {
      for (let q = p + 1; q < n; q++) {
        const apq = Math.abs(A[p * n + q]);
        if (apq > maxOff) maxOff = apq;
      }
    }
    if (maxOff < eps) break;

    for (let p = 0; p < n - 1; p++) {
      for (let q = p + 1; q < n; q++) {
        const apq = A[p * n + q];
        if (Math.abs(apq) < eps) continue;
        const app = A[p * n + p];
        const aqq = A[q * n + q];
        const tau = (aqq - app) / (2.0 * apq);
        const t = tau >= 0.0
          ? 1.0 / (tau + Math.sqrt(1.0 + tau * tau))
          : -1.0 / (-tau + Math.sqrt(1.0 + tau * tau));
        const c = 1.0 / Math.sqrt(1.0 + t * t);
        const s = t * c;

        A[p * n + p] = app - t * apq;
        A[q * n + q] = aqq + t * apq;
        A[p * n + q] = 0.0;
        A[q * n + p] = 0.0;

        for (let r = 0; r < n; r++) {
          if (r === p || r === q) continue;
          const arp = A[r * n + p];
          const arq = A[r * n + q];
          const newRp = c * arp - s * arq;
          const newRq = s * arp + c * arq;
          A[r * n + p] = newRp;
          A[p * n + r] = newRp;
          A[r * n + q] = newRq;
          A[q * n + r] = newRq;
        }
      }
    }
  }

  const evals = new Float64Array(n);
  for (let i = 0; i < n; i++) evals[i] = Math.max(0.0, A[i * n + i]);
  return Float64Array.from(evals).sort((a, b) => b - a);
}

export function computeSvdStatsFromShapeRows(shapeRows) {
  const m = shapeRows.length;
  if (m < 4) {
    return {
      voicedFrames: m,
      svd90: 0,
      svd95: 0,
      effectiveRank: 0,
      top2SharePct: 0,
      cumSharesPct: [],
    };
  }

  const colMean = new Float64Array(N_BANDS);
  for (let r = 0; r < m; r++) {
    const row = shapeRows[r];
    for (let j = 0; j < N_BANDS; j++) colMean[j] += row[j];
  }
  for (let j = 0; j < N_BANDS; j++) colMean[j] /= m;

  const cov = new Float64Array(N_BANDS * N_BANDS);
  const diff = new Float64Array(N_BANDS);
  for (let r = 0; r < m; r++) {
    const row = shapeRows[r];
    for (let j = 0; j < N_BANDS; j++) diff[j] = row[j] - colMean[j];
    for (let i = 0; i < N_BANDS; i++) {
      const di = diff[i];
      const base = i * N_BANDS;
      for (let j = i; j < N_BANDS; j++) cov[base + j] += di * diff[j];
    }
  }
  for (let i = 0; i < N_BANDS; i++) {
    for (let j = 0; j < i; j++) cov[i * N_BANDS + j] = cov[j * N_BANDS + i];
  }

  const lambdas = jacobiEigenSymmetric(cov, N_BANDS);
  let totVar = 0.0;
  let svSum = 0.0;
  const sv = new Float64Array(N_BANDS);
  for (let i = 0; i < N_BANDS; i++) {
    totVar += lambdas[i];
    sv[i] = Math.sqrt(lambdas[i]);
    svSum += sv[i];
  }

  if (totVar <= 1e-12 || svSum <= 1e-12) {
    return {
      voicedFrames: m,
      svd90: 1,
      svd95: 1,
      effectiveRank: 1,
      top2SharePct: 100,
      cumSharesPct: Array(12).fill(100),
    };
  }

  let cum = 0.0;
  let svd90 = N_BANDS;
  let svd95 = N_BANDS;
  const cumSharesPct = [];
  let entropy = 0.0;

  for (let i = 0; i < N_BANDS; i++) {
    cum += lambdas[i] / totVar;
    if (i < 12) cumSharesPct.push(Number((cum * 100.0).toFixed(2)));
    if (svd90 === N_BANDS && cum >= 0.90 - 1e-12) svd90 = i + 1;
    if (svd95 === N_BANDS && cum >= 0.95 - 1e-12) svd95 = i + 1;
    const q = sv[i] / svSum;
    if (q > 1e-15) entropy -= q * Math.log(q);
  }

  const top2 = ((lambdas[0] + lambdas[1]) / totVar) * 100.0;

  return {
    voicedFrames: m,
    svd90,
    svd95,
    effectiveRank: Number(Math.exp(entropy).toFixed(2)),
    top2SharePct: Number(top2.toFixed(2)),
    cumSharesPct,
  };
}

function nextPow2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

function computeFastModPct(allShapes, mask, fsFrame = 100.0) {
  const n = mask.length;
  let totModEnergy = 0.0;
  let fastModEnergy = 0.0;
  let runStart = -1;

  for (let t = 0; t <= n; t++) {
    const on = t < n && mask[t] === 1;
    if (on && runStart < 0) runStart = t;
    else if (!on && runStart >= 0) {
      const runLen = t - runStart;
      if (runLen >= 16) {
        const mLen = runLen * 2;
        const nFft = nextPow2(mLen);
        const re = new Float64Array(nFft);
        const im = new Float64Array(nFft);

        for (let b = 0; b < N_BANDS; b++) {
          let mu = 0.0;
          for (let k = 0; k < runLen; k++) mu += allShapes[runStart + k][b];
          mu /= runLen;
          re.fill(0.0);
          im.fill(0.0);
          for (let k = 0; k < runLen; k++) {
            const v = allShapes[runStart + k][b] - mu;
            re[k] = v;
            re[mLen - 1 - k] = v;
          }
          fftRadix2Dir(re, im, false);
          for (let k = 1; k < nFft; k++) {
            const fHz = k <= nFft >> 1 ? (k * fsFrame) / nFft : ((nFft - k) * fsFrame) / nFft;
            const p = (re[k] * re[k] + im[k] * im[k]) / nFft;
            totModEnergy += p;
            if (fHz >= 12.0) fastModEnergy += p;
          }
        }
      }
      runStart = -1;
    }
  }
  return totModEnergy > 1e-12 ? Number(((fastModEnergy / totModEnergy) * 100.0).toFixed(2)) : 0.0;
}

export function extractFlightShapeFromSamples(samples, sampleRate) {
  const srWork = 24000;
  const pcm = resampleMono(samples, sampleRate, srWork);
  const hop = 240; // 10 ms
  const nFrames = Math.floor(pcm.length / hop);
  if (nFrames < 6) {
    return { activeRows: [], tractRows: [], fastMod12HzPct: 0 };
  }

  const centers = new Int32Array(nFrames);
  const f0s = new Float64Array(nFrames);
  const levels = new Float64Array(nFrames);
  let maxLevel = -120.0;

  const minLag = 36;
  const maxLag = 290;
  const halfWin = 420;
  const nFftAc = 2048;
  const acRe = new Float64Array(nFftAc);
  const acIm = new Float64Array(nFftAc);
  const energy = new Float64Array(841);

  for (let t = 0; t < nFrames; t++) {
    const c = t * hop + (hop >> 1);
    centers[t] = c;

    let frameSq = 0.0;
    const s0 = t * hop;
    for (let i = 0; i < hop; i++) {
      const v = pcm[s0 + i];
      frameSq += v * v;
    }
    const lv = 10.0 * Math.log10(frameSq / hop + 1e-12);
    levels[t] = lv;
    if (lv > maxLevel) maxLevel = lv;

    let mean = 0.0;
    for (let i = -halfWin; i < halfWin; i++) {
      const idx = c + i;
      if (idx >= 0 && idx < pcm.length) mean += pcm[idx];
    }
    mean /= 840.0;

    acRe.fill(0.0);
    acIm.fill(0.0);
    energy[0] = 0.0;
    let sqMean = 0.0;
    for (let i = 0; i < 840; i++) {
      const idx = c - halfWin + i;
      const z = idx >= 0 && idx < pcm.length ? pcm[idx] - mean : 0.0;
      acRe[i] = z;
      const zz = z * z;
      sqMean += zz;
      energy[i + 1] = energy[i] + zz;
    }
    if (sqMean / 840.0 < 1e-9) continue;

    fftRadix2Dir(acRe, acIm, false);
    for (let k = 0; k < nFftAc; k++) {
      acRe[k] = acRe[k] * acRe[k] + acIm[k] * acIm[k];
      acIm[k] = 0.0;
    }
    fftRadix2Dir(acRe, acIm, true);

    const scores = new Float64Array(maxLag + 2);
    for (let lg = minLag - 1; lg <= maxLag + 1; lg++) {
      const denom = energy[840 - lg] + energy[840] - energy[lg] + 1e-12;
      scores[lg] = (2.0 * acRe[lg]) / denom;
    }

    let bestJ = -1;
    let bestPenalized = -1e9;
    for (let lg = minLag; lg <= maxLag; lg++) {
      if (scores[lg] > scores[lg - 1] && scores[lg] >= scores[lg + 1]) {
        const pen = scores[lg] - 0.00062 * lg;
        if (pen > bestPenalized) {
          bestPenalized = pen;
          bestJ = lg;
        }
      }
    }
    if (bestJ < minLag || scores[bestJ] < 0.57) continue;

    const a = scores[bestJ - 1];
    const b = scores[bestJ];
    const d = scores[bestJ + 1];
    const denom = a - 2.0 * b + d;
    const delta = Math.abs(denom) > 1e-12 ? (0.5 * (a - d)) / denom : 0.0;
    const lagRef = bestJ + delta;
    if (lagRef > 1e-3) {
      f0s[t] = Math.round((srWork / lagRef) * 32.0) / 32.0;
    }
  }

  for (let i = 1; i < nFrames - 1; i++) {
    if (f0s[i - 1] > 0 && f0s[i + 1] > 0 && Math.abs(Math.log(f0s[i - 1] / f0s[i + 1])) < 0.11) {
      const mid = Math.sqrt(f0s[i - 1] * f0s[i + 1]);
      if (Math.abs(f0s[i] / mid - 1.0) > 0.26) f0s[i] = mid;
    } else if (f0s[i - 1] === 0 && f0s[i + 1] === 0) {
      f0s[i] = 0;
    }
  }

  const voicedIndices = [];
  for (let i = 0; i < nFrames; i++) if (f0s[i] > 0) voicedIndices.push(i);
  if (voicedIndices.length < 4) {
    return { activeRows: [], tractRows: [], fastMod12HzPct: 0 };
  }

  const cycles = new Float64Array(pcm.length);
  let vp = 0;
  let cumCyc = 0.0;
  for (let s = 0; s < pcm.length; s++) {
    let hz;
    if (s <= centers[voicedIndices[0]]) {
      hz = f0s[voicedIndices[0]];
    } else if (s >= centers[voicedIndices[voicedIndices.length - 1]]) {
      hz = f0s[voicedIndices[voicedIndices.length - 1]];
    } else {
      while (vp + 1 < voicedIndices.length - 1 && centers[voicedIndices[vp + 1]] < s) vp++;
      const c0 = centers[voicedIndices[vp]];
      const c1 = centers[voicedIndices[vp + 1]];
      const u = (s - c0) / Math.max(1, c1 - c0);
      hz = f0s[voicedIndices[vp]] * (1.0 - u) + f0s[voicedIndices[vp + 1]] * u;
    }
    cumCyc += hz / srWork;
    cycles[s] = cumCyc;
  }

  const sampleAtCycle = (targetCyc) => {
    if (targetCyc <= cycles[0] || targetCyc >= cycles[pcm.length - 1]) return 0.0;
    let lo = 0;
    let hi = pcm.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (cycles[mid] <= targetCyc) lo = mid;
      else hi = mid;
    }
    const span = Math.max(1e-12, cycles[hi] - cycles[lo]);
    const u = (targetCyc - cycles[lo]) / span;
    return pcm[lo] * (1.0 - u) + pcm[hi] * u;
  };

  const allShapes = new Array(nFrames);
  const allTractShapes = new Array(nFrames);
  const re1024 = new Float64Array(1024);
  const im1024 = new Float64Array(1024);

  for (let t = 0; t < nFrames; t++) {
    const row = new Float64Array(N_BANDS);
    const tractRow = new Float64Array(N_BANDS);
    const f = f0s[t];
    if (f <= 0) {
      allShapes[t] = row;
      allTractShapes[t] = tractRow;
      continue;
    }

    const c = centers[t];
    const cCyc = cycles[c];
    im1024.fill(0.0);
    for (let k = 0; k < 1024; k++) {
      const posCyc = cCyc + (k - 512) / 256.0;
      re1024[k] = sampleAtCycle(posCyc) * HANN_1024[k];
    }
    fftRadix2Dir(re1024, im1024, false);

    const K = Math.min(120, Math.floor(10900.0 / f));
    const hErbs = new Float64Array(K);
    const hDbs = new Float64Array(K);
    const scale = 2.0 / HANN_1024_SUM;
    for (let m = 1; m <= K; m++) {
      const bin = 4 * m;
      const amp = Math.hypot(re1024[bin], im1024[bin]) * scale;
      hErbs[m - 1] = hzToErbFlight(m * f);
      hDbs[m - 1] = 20.0 * Math.log10(Math.max(1e-7, amp));
    }

    const erbDb = interpPiecewiseLinear(hErbs, hDbs, VOICED_ERB_GRID);
    let mu = 0.0;
    for (let b = 0; b < N_BANDS; b++) {
      const qDb = quantize05Db(erbDb[b]);
      row[b] = qDb;
      mu += qDb;
    }
    mu /= N_BANDS;
    for (let b = 0; b < N_BANDS; b++) row[b] -= mu;
    allShapes[t] = row;

    let muT = 0.0;
    for (let b = 0; b < N_BANDS; b++) {
      const gHz = Math.max(f, VOICED_HZ_GRID[b]);
      const sigHz = Math.max(105.0, 0.78 * f);
      let s = 0.0;
      let wTot = 0.0;
      for (let m = 1; m <= K; m++) {
        const df = (m * f - gHz) / sigHz;
        if (Math.abs(df) > 3.5) continue;
        const w = Math.exp(-0.5 * df * df);
        s += w * hDbs[m - 1];
        wTot += w;
      }
      tractRow[b] = wTot > 1e-9 ? s / wTot : erbDb[b];
      muT += tractRow[b];
    }
    muT /= N_BANDS;
    for (let b = 0; b < N_BANDS; b++) tractRow[b] -= muT;
    allTractShapes[t] = tractRow;
  }

  const mask = new Uint8Array(nFrames);
  const activeRows = [];
  const tractRows = [];
  for (let t = 0; t < nFrames; t++) {
    const interior = t > 0 && t + 1 < nFrames && f0s[t - 1] > 0 && f0s[t + 1] > 0;
    if (f0s[t] > 0 && levels[t] > maxLevel - 35.0) {
      mask[t] = 1;
      activeRows.push(allShapes[t]);
      if (interior) {
        const smRow = new Float64Array(N_BANDS);
        const rPrev = allTractShapes[t - 1];
        const rCur = allTractShapes[t];
        const rNext = allTractShapes[t + 1];
        for (let b = 0; b < N_BANDS; b++) {
          smRow[b] = 0.25 * rPrev[b] + 0.50 * rCur[b] + 0.25 * rNext[b];
        }
        tractRows.push(smRow);
      }
    }
  }

  return {
    activeRows,
    tractRows,
    fastMod12HzPct: computeFastModPct(allShapes, mask, 100.0),
  };
}

export function measureVowelSobriety(samples, sampleRate, opts = {}) {
  const tractRows = Array.isArray(opts._tractRows)
    ? opts._tractRows
    : extractFlightShapeFromSamples(samples, sampleRate).tractRows;
  const m = tractRows.length;
  if (m < 6) {
    return {
      status: "SOBER_CRISP",
      sobrietyScorePct: 100,
      plateauDriftDb: 0,
      pharyngealCombDb: 0,
      coreSpreadDb: 0,
      flags: [],
      evaluatedFrames: m,
    };
  }

  let combSq = 0.0;
  let combN = 0;
  for (let t = 0; t < m; t++) {
    const r = tractRows[t];
    for (let b = 6; b <= 15; b++) {
      const d2 = r[b + 1] - 2.0 * r[b] + r[b - 1];
      combSq += d2 * d2;
      combN++;
    }
  }
  const pharyngealCombDb = Number(Math.sqrt(combSq / Math.max(1, combN)).toFixed(3));

  const vels = [];
  for (let t = 1; t < m - 1; t++) {
    let sq = 0.0;
    const rPrev = tractRows[t - 1];
    const rNext = tractRows[t + 1];
    for (let b = 5; b <= 16; b++) {
      const dv = 0.5 * (rNext[b] - rPrev[b]);
      sq += dv * dv;
    }
    vels.push(Math.sqrt(sq / 12.0));
  }
  vels.sort((a, b) => a - b);
  const plateauDriftDb = Number((vels[Math.floor(vels.length * 0.25)] || 0.0).toFixed(3));

  const i0 = Math.floor(m * 0.20);
  const i1 = Math.max(i0 + 4, Math.min(m, Math.floor(m * 0.80)));
  const coreLen = Math.max(1, i1 - i0);
  let spreadSq = 0.0;
  for (let b = 5; b <= 16; b++) {
    let mu = 0.0;
    for (let t = i0; t < i1; t++) mu += tractRows[t][b] / coreLen;
    let v = 0.0;
    for (let t = i0; t < i1; t++) {
      const d = tractRows[t][b] - mu;
      v += (d * d) / coreLen;
    }
    spreadSq += v / 12.0;
  }
  const coreSpreadDb = Number(Math.sqrt(spreadSq).toFixed(3));

  const combLimit = opts.monophthong ? 2.20 : 2.04;
  const driftLimit = opts.monophthong ? 0.36 : 0.58;
  const flags = [];
  if (plateauDriftDb > driftLimit) flags.push("DRUNK_SLUR");
  if (pharyngealCombDb > combLimit) flags.push("PHARYNGEAL_HONK");
  if (opts.monophthong && coreSpreadDb > 1.65) flags.push("MONOPHTHONG_WOBBLE");

  const penDrift = Math.max(0.0, (plateauDriftDb - driftLimit * 0.65) / Math.max(0.1, driftLimit * 0.35));
  const penComb = Math.max(0.0, (pharyngealCombDb - (combLimit - 0.24)) / 0.24);
  const penMono = opts.monophthong ? Math.max(0.0, (coreSpreadDb - 1.32) / 0.33) : 0.0;
  const rawScore = 100.0 - 16.0 * penDrift - 18.0 * penComb - 18.0 * penMono - (flags.length ? 22.0 : 0.0);
  const sobrietyScorePct = Number(Math.max(0.0, Math.min(100.0, rawScore)).toFixed(1));

  return {
    status: flags.length === 0 ? "SOBER_CRISP" : "DRUNK_HONK_SUSPECT",
    sobrietyScorePct,
    plateauDriftDb,
    pharyngealCombDb,
    coreSpreadDb,
    flags,
    evaluatedFrames: m,
  };
}

export function computeWeight2DirSharePct(shapeRows) {
  const m = shapeRows.length;
  if (m < 4) return 0;
  const tVec = new Float64Array(N_BANDS);
  const mVec = new Float64Array(N_BANDS);
  let tMu = 0.0;
  let mMu = 0.0;
  for (let b = 0; b < N_BANDS; b++) {
    const h = VOICED_HZ_GRID[b];
    tVec[b] = Math.max(0.0, Math.min(1.0, (h - 750.0) / 2000.0));
    mVec[b] = Math.max(0.0, Math.min(1.0, (h - 850.0) / 500.0)) * Math.max(0.0, Math.min(1.0, (5500.0 - h) / 2200.0));
    tMu += tVec[b];
    mMu += mVec[b];
  }
  tMu /= N_BANDS;
  mMu /= N_BANDS;
  let n0 = 0.0;
  for (let b = 0; b < N_BANDS; b++) {
    tVec[b] -= tMu;
    mVec[b] -= mMu;
    n0 += tVec[b] * tVec[b];
  }
  n0 = Math.sqrt(n0) || 1.0;
  for (let b = 0; b < N_BANDS; b++) tVec[b] /= n0;
  let dot01 = 0.0;
  for (let b = 0; b < N_BANDS; b++) dot01 += mVec[b] * tVec[b];
  let n1 = 0.0;
  for (let b = 0; b < N_BANDS; b++) {
    mVec[b] -= dot01 * tVec[b];
    n1 += mVec[b] * mVec[b];
  }
  n1 = Math.sqrt(n1) || 1.0;
  for (let b = 0; b < N_BANDS; b++) mVec[b] /= n1;

  const colMean = new Float64Array(N_BANDS);
  for (let r = 0; r < m; r++) for (let b = 0; b < N_BANDS; b++) colMean[b] += shapeRows[r][b] / m;

  let projSq = 0.0;
  let totSq = 0.0;
  for (let r = 0; r < m; r++) {
    let c0 = 0.0;
    let c1 = 0.0;
    for (let b = 0; b < N_BANDS; b++) {
      const x = shapeRows[r][b] - colMean[b];
      totSq += x * x;
      c0 += x * tVec[b];
      c1 += x * mVec[b];
    }
    projSq += c0 * c0 + c1 * c1;
  }
  return totSq > 1e-12 ? Number(((projSq / totSq) * 100.0).toFixed(2)) : 0.0;
}

export function measureFlightVowelSvd(samples, sampleRate, opts = {}) {
  const { activeRows, tractRows, fastMod12HzPct } = extractFlightShapeFromSamples(samples, sampleRate);
  const wavStats = computeSvdStatsFromShapeRows(activeRows);
  const effTractRows = tractRows.length >= 4 ? tractRows : activeRows;
  const tractStats = computeSvdStatsFromShapeRows(effTractRows);
  return {
    ...wavStats,
    tractSvd90: tractStats.svd90,
    tractEffectiveRank: tractStats.effectiveRank,
    tractTop2SharePct: tractStats.top2SharePct,
    tractCumSharesPct: tractStats.cumSharesPct,
    weight2DirSharePct: computeWeight2DirSharePct(effTractRows),
    fastMod12HzPct,
    sobriety: measureVowelSobriety(samples, sampleRate, { ...opts, _tractRows: tractRows }),
  };
}

export function measureFlightFromKoeBytes(koeBytes) {
  const u8 = koeBytes instanceof Uint8Array ? koeBytes : new Uint8Array(koeBytes);
  if (u8.length < 68 || u8[0] !== 0x4b || u8[1] !== 0x4f || u8[2] !== 0x45 || u8[3] !== 0x31) {
    throw new Error("Invalid KOE1 magic header");
  }
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const nFrames = Math.floor((u8.length - 16) / 52);
  const allShapes = [];
  const levels = new Float64Array(nFrames);
  const f0s = new Float64Array(nFrames);
  let maxLevel = -120.0;

  for (let t = 0; t < nFrames; t++) {
    const base = 16 + t * 52;
    const f0 = dv.getUint16(base, true);
    f0s[t] = f0;
    const row = new Float64Array(N_BANDS);
    let mu = 0.0;
    let linPow = 0.0;
    for (let b = 0; b < N_BANDS; b++) {
      const db = DB_FLOOR + u8[base + 4 + b] * DB_STEP;
      row[b] = db;
      mu += db;
      linPow += Math.pow(10.0, db / 10.0);
    }
    mu /= N_BANDS;
    for (let b = 0; b < N_BANDS; b++) row[b] -= mu;
    allShapes.push(row);
    const lv = 10.0 * Math.log10(linPow + 1e-12);
    levels[t] = lv;
    if (lv > maxLevel) maxLevel = lv;
  }

  const mask = new Uint8Array(allShapes.length);
  const activeRows = [];
  for (let t = 0; t < allShapes.length; t++) {
    if (f0s[t] > 0 && levels[t] > maxLevel - 35.0) {
      mask[t] = 1;
      activeRows.push(allShapes[t]);
    }
  }
  const stats = computeSvdStatsFromShapeRows(activeRows);
  return {
    ...stats,
    tractSvd90: stats.svd90,
    tractEffectiveRank: stats.effectiveRank,
    tractTop2SharePct: stats.top2SharePct,
    tractCumSharesPct: stats.cumSharesPct,
    weight2DirSharePct: computeWeight2DirSharePct(activeRows),
    fastMod12HzPct: computeFastModPct(allShapes, mask, 100.0),
  };
}
