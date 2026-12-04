/**
 * src/features.mjs — Backward-compatible v0.1 + F7–F32 feature extractor
 * and full AudioProfile extractor for LLM Audio Vision.
 *
 * Zero external dependencies. Pure ES Module.
 */

import {
  fftRadix2,
  hannWindow,
  computeMelFilterbank,
  estimateF0Parabolic,
  computeCycleJitter,
  computeRoughness,
  computeCepstrumComb,
  computeModulationDft,
  computeMpsRoughness,
  computeSubharmonicRatio,
  computeBicoherence,
  computeScatteringTexture,
  computePermutationEntropy,
  pearson,
  median,
  percentile,
} from "./dsp.mjs";

function finite(v, fallback = 0) {
  return Number.isFinite(v) ? v : fallback;
}

function roundTo(v, digits) {
  const f = finite(v, 0);
  const scale = Math.pow(10, digits);
  return Math.round(f * scale) / scale;
}

function nextPow2(v) {
  let p = 1;
  while (p < v) p <<= 1;
  return p;
}

function meanOf(arr) {
  if (!arr.length) return 0;
  let s = 0;
  for (let i = 0; i < arr.length; i++) s += arr[i];
  return s / arr.length;
}

function stdOf(arr, m = null) {
  if (arr.length < 2) return 0;
  const mu = m === null ? meanOf(arr) : m;
  let sq = 0;
  for (let i = 0; i < arr.length; i++) {
    const d = arr[i] - mu;
    sq += d * d;
  }
  return Math.sqrt(sq / arr.length);
}

/**
 * Evaluate exact 50/100/150 Hz vs 60/120/180 Hz mains hum across the entire signal
 * using 200ms Hann-windowed Goertzel/DFT blocks so 50 Hz and 60 Hz are cleanly resolved.
 */
function analyzeMainsHum(samples, sampleRate) {
  const rawN = samples.length;
  if (rawN < 64 || sampleRate <= 0) {
    return { mainsHumRatio: 0, mainsPersistence: 0, mainsFreqHz: 0 };
  }

  // Decimate via box-averaging to ~2400 Hz (Nyquist ~1200 Hz >> 180 Hz) for >15x speedup
  const decFactor = sampleRate > 3000 ? Math.max(1, Math.floor(sampleRate / 2400)) : 1;
  const sr = sampleRate / decFactor;
  const n = Math.floor(rawN / decFactor);
  if (n < 32) {
    return { mainsHumRatio: 0, mainsPersistence: 0, mainsFreqHz: 0 };
  }

  const sig = decFactor > 1 ? new Float32Array(n) : samples;
  if (decFactor > 1) {
    const invDec = 1 / decFactor;
    for (let i = 0; i < n; i++) {
      let s = 0;
      const base = i * decFactor;
      for (let k = 0; k < decFactor; k++) s += samples[base + k];
      sig[i] = s * invDec;
    }
  }

  const blockLen = Math.min(n, Math.max(32, Math.round(sr * 0.2)));
  const step = Math.max(16, Math.round(blockLen * 0.5));
  const win = hannWindow(blockLen);
  let winSqSum = 0;
  for (let i = 0; i < blockLen; i++) winSqSum += win[i] * win[i];
  if (winSqSum <= 1e-12) {
    return { mainsHumRatio: 0, mainsPersistence: 0, mainsFreqHz: 0 };
  }

  const freqs50 = [50, 100, 150];
  const freqs60 = [60, 120, 180];

  const tonePower = (start, freqHz, mean) => {
    const omega = (2 * Math.PI * freqHz) / sr;
    const cosW = Math.cos(omega);
    const sinW = Math.sin(omega);
    let c = 1;
    let s = 0;
    let re = 0;
    let im = 0;
    for (let i = 0; i < blockLen; i++) {
      const x = (sig[start + i] - mean) * win[i];
      re += x * c;
      im -= x * s;
      const nc = c * cosW - s * sinW;
      s = s * cosW + c * sinW;
      c = nc;
    }
    return (2 * (re * re + im * im)) / (blockLen * winSqSum);
  };

  let ratio50Sum = 0;
  let ratio60Sum = 0;
  let persist50 = 0;
  let persist60 = 0;
  let blockCount = 0;

  for (let start = 0; start + blockLen <= n; start += step) {
    let mean = 0;
    for (let i = 0; i < blockLen; i++) mean += sig[start + i];
    mean /= blockLen;

    let totalPower = 0;
    for (let i = 0; i < blockLen; i++) {
      const x = (sig[start + i] - mean) * win[i];
      totalPower += x * x;
    }
    totalPower /= winSqSum;

    let p50 = 0;
    let p60 = 0;
    if (totalPower > 1e-12) {
      for (const f of freqs50) p50 += tonePower(start, f, mean);
      for (const f of freqs60) p60 += tonePower(start, f, mean);
    }

    const r50 = totalPower > 1e-12 ? Math.min(1, p50 / totalPower) : 0;
    const r60 = totalPower > 1e-12 ? Math.min(1, p60 / totalPower) : 0;
    ratio50Sum += r50;
    ratio60Sum += r60;
    if (r50 >= 0.05 && p50 > 1e-9) persist50++;
    if (r60 >= 0.05 && p60 > 1e-9) persist60++;
    blockCount++;
  }

  if (blockCount === 0) {
    return { mainsHumRatio: 0, mainsPersistence: 0, mainsFreqHz: 0 };
  }

  const mean50 = ratio50Sum / blockCount;
  const mean60 = ratio60Sum / blockCount;

  if (mean60 >= mean50) {
    return {
      mainsHumRatio: mean60,
      mainsPersistence: persist60 / blockCount,
      mainsFreqHz: mean60 > 1e-5 ? 60 : 0,
    };
  }
  return {
    mainsHumRatio: mean50,
    mainsPersistence: persist50 / blockCount,
    mainsFreqHz: mean50 > 1e-5 ? 50 : 0,
  };
}

/**
 * Frames that are a short local spike (width at 70% of the peak under 80ms,
 * which is a ~30ms waveform spike after the 25ms RMS frame, and at least 1.6×
 * the loudest nearby frame). Used so an early nasal peak cannot own the tail
 * amplitude reference.
 */
function shortPeakMask(frames) {
  const mask = new Uint8Array(frames.length);
  if (frames.length < 5) return mask;
  const dt = Math.max(1e-4, frames[1].timeSec - frames[0].timeSec);
  const half = Math.max(2, Math.round(0.08 / dt));
  for (let i = 1; i + 1 < frames.length; i++) {
    const r = frames[i].rms;
    if (!(r >= frames[i - 1].rms && r >= frames[i + 1].rms) || r < 1e-4) continue;
    const level = r * 0.7;
    let left = i;
    while (left > 0 && frames[left - 1].rms >= level) left--;
    let right = i;
    while (right + 1 < frames.length && frames[right + 1].rms >= level) right++;
    const widthSec = frames[right].timeSec - frames[left].timeSec;
    // 25ms RMS frames smear a ~30ms nasal spike out to ~60–80ms.
    if (widthSec > 0.08) continue;
    const neigh = [];
    const j0 = Math.max(0, i - half);
    const j1 = Math.min(frames.length - 1, i + half);
    for (let j = j0; j <= j1; j++) {
      if (j < left || j > right) neigh.push(frames[j].rms);
    }
    if (neigh.length < 2) continue;
    let neighMax = 0;
    for (let k = 0; k < neigh.length; k++) if (neigh[k] > neighMax) neighMax = neigh[k];
    // Median is ~0 when the spike sits in a pause, which hid の/ね peaks.
    // Compare with the loudest nearby frame outside the spike instead.
    if (r >= Math.max(neighMax, 1e-4) * 1.6) {
      for (let j = left; j <= right; j++) mask[j] = 1;
    }
  }
  return mask;
}

/**
 * Tail reference level. Identical to maxRms unless a short peak (not in the
 * final 180ms) is what holds the global maximum. Smoothing that peak then
 * cannot slide the 65% line down onto a pre-existing ending.
 */
function resolveTailRefRms(frames, maxRms) {
  if (!frames.length || !(maxRms > 1e-8)) return maxRms;
  const mask = shortPeakMask(frames);
  const lastT = frames[frames.length - 1].timeSec;
  let owns = false;
  let bodyMax = 0;
  let bodyN = 0;
  for (let i = 0; i < frames.length; i++) {
    const nearEnd = lastT - frames[i].timeSec <= 0.18;
    const rms = frames[i].rms;
    if (mask[i] && !nearEnd && rms >= maxRms * 0.98) owns = true;
    if (!mask[i] || nearEnd) {
      bodyN++;
      if (rms > bodyMax) bodyMax = rms;
    }
  }
  if (owns && bodyN >= 3 && bodyMax >= maxRms * 0.2 && bodyMax < maxRms * 0.98) return bodyMax;
  return maxRms;
}

/**
 * Core single-pass STFT + frame analysis shared by extractAudioProfile and extractFeatures.
 */
function runCoreAnalysis(samplesInput, sampleRateInput, opts = {}) {
  const samples = samplesInput ?? new Float32Array(0);
  const n = samples.length;
  const sampleRate = Number.isFinite(sampleRateInput) && sampleRateInput > 0 ? sampleRateInput : 44100;
  const durationSec = n / sampleRate;

  const hopMs = opts.hopMs ?? 10;
  const melBands = opts.melBands ?? 48;
  const fMin = opts.fMin ?? 30;
  const fMax = opts.fMax ?? 8000;

  const frameSize = Math.max(256, Math.round(sampleRate * 0.025)); // 25ms (v0.1 exact)
  const hopSize = Math.max(128, Math.round(sampleRate * (hopMs / 1000))); // 10ms (v0.1 exact)
  const hopSec = hopSize / sampleRate;
  const fftSize = opts.fftSize
    ? nextPow2(Math.max(256, opts.fftSize))
    : nextPow2(Math.max(512, frameSize));
  const halfBins = (fftSize >> 1) + 1;
  const binHz = sampleRate / fftSize;

  // Global waveform scan: peak, clipCount, maxSampleJump, DC offset, exact flat-top clipping, click jumps
  let peak = 0;
  let clipCount = 0;
  let maxSampleJump = 0;
  let sumAll = 0;
  let diffSqAll = 0;
  let maxRawDiff = 0;
  let maxRawDiffIdx = 0;

  for (let i = 0; i < n; i++) {
    const x = Number.isFinite(samples[i]) ? samples[i] : 0;
    const a = Math.abs(x);
    sumAll += x;
    if (a > peak) peak = a;
    if (a >= 0.995) clipCount++;
    if (i > 0) {
      const prev = Number.isFinite(samples[i - 1]) ? samples[i - 1] : 0;
      const d = Math.abs(x - prev);
      diffSqAll += d * d;
      if (d > maxSampleJump) maxSampleJump = d;
      if (d > maxRawDiff) {
        maxRawDiff = d;
        maxRawDiffIdx = i;
      }
    }
  }

  const dcOffset = n > 0 ? sumAll / n : 0;
  let acSqSum = 0;
  for (let i = 0; i < n; i++) {
    const x = (Number.isFinite(samples[i]) ? samples[i] : 0) - dcOffset;
    acSqSum += x * x;
  }
  const acRms = n > 0 ? Math.sqrt(acSqSum / n) : 0;
  const dcToRmsRatio =
    Math.abs(dcOffset) > 1e-9
      ? acRms > 1e-6
        ? Math.min(100, Math.abs(dcOffset) / acRms)
        : 100
      : 0;

  // F7: Sub-full-scale flat-top clipping plateau detection
  let exactFlatSamples = 0;
  let clippedPeakCycles = 0;
  if (peak > 1e-4 && n >= 4) {
    const flatAmpThresh = 0.97 * peak;
    const flatDiffThresh = 1.5e-4 * peak;
    let runLen = 1;
    let inPlateau = Math.abs(samples[0]) >= flatAmpThresh;
    for (let i = 1; i < n; i++) {
      const x = Number.isFinite(samples[i]) ? samples[i] : 0;
      const prev = Number.isFinite(samples[i - 1]) ? samples[i - 1] : 0;
      const sameHigh =
        Math.abs(x) >= flatAmpThresh &&
        Math.abs(prev) >= flatAmpThresh &&
        Math.sign(x) === Math.sign(prev) &&
        Math.abs(x - prev) <= flatDiffThresh;
      if (sameHigh) {
        if (!inPlateau) {
          inPlateau = true;
          runLen = 2;
        } else {
          runLen++;
        }
      } else {
        if (inPlateau && runLen >= 4) {
          exactFlatSamples += runLen;
          clippedPeakCycles++;
        }
        inPlateau = Math.abs(x) >= flatAmpThresh;
        runLen = 1;
      }
    }
    if (inPlateau && runLen >= 4) {
      exactFlatSamples += runLen;
      clippedPeakCycles++;
    }
  }
  const exactFlatRatio = n > 0 ? exactFlatSamples / n : 0;

  // Scale-invariant normalized buffer (matching v0.1)
  const norm = new Float32Array(n);
  const invPeak = peak > 1e-6 ? 1 / peak : 1;
  for (let i = 0; i < n; i++) {
    const x = Number.isFinite(samples[i]) ? samples[i] : 0;
    norm[i] = x * invPeak;
  }

  // Precompute STFT window & Mel filterbank
  const win = hannWindow(fftSize);
  const melFb = computeMelFilterbank(fftSize, sampleRate, melBands, fMin, fMax);
  const re = new Float64Array(fftSize);
  const im = new Float64Array(fftSize);
  const mag = new Float32Array(halfBins);
  const pow = new Float32Array(halfBins);
  const powPrefix = new Float64Array(halfBins + 1);
  const neighScratch = new Float32Array(36);

  // Band bin bounds
  const binOf = (hz) => Math.max(0, Math.min(halfBins - 1, Math.round(hz / binHz)));
  const b20 = Math.max(1, binOf(20));
  const b60 = Math.max(1, binOf(60));
  const b80 = Math.max(1, binOf(80));
  const b90 = binOf(90);
  const b150 = binOf(150);
  const b200 = binOf(200);
  const b250 = binOf(250);
  const b300 = binOf(300);
  const b450 = binOf(450);
  const b600 = binOf(600);
  const b650 = binOf(650);
  const b1000 = binOf(1000);
  const b2000 = binOf(2000);
  const b2200 = binOf(2200);
  const b2500 = binOf(2500);
  const b2800 = binOf(2800);
  const b3400 = binOf(3400);
  const b3500 = binOf(3500);
  const b4000 = binOf(4000);
  const b4500 = binOf(4500);
  const b5000 = binOf(5000);
  const b5500 = binOf(5500);
  const b6500 = binOf(6500);
  const b7000 = binOf(7000);
  const b8000 = binOf(8000);
  const b10000 = binOf(10000);
  const b11000 = binOf(11000);
  const b500 = binOf(500);
  const b1500 = binOf(1500);
  const b1800 = binOf(1800);
  const b3000 = binOf(3000);
  const b3800 = binOf(3800);
  const b4200 = binOf(4200);
  const b4600 = binOf(4600);
  const b4700 = binOf(4700);
  const b5200 = binOf(5200);
  const b5400 = binOf(5400);
  const b6200 = binOf(6200);
  const aliasStartBin = sampleRate > 16000 ? b8000 : Math.max(1, Math.floor((halfBins - 1) * 0.7));
  const minDomBin = Math.max(1, Math.ceil(50 / binHz));

  const frames = [];
  const frameExtras = [];
  const dbMatrix = [];
  const times = [];

  // Accumulators for spectralSlice and cepstrum
  const meanPow = new Float64Array(halfBins);
  const peakPow = new Float64Array(halfBins);
  const meanLogMag = new Float64Array(halfBins);
  let specFrameCount = 0;

  let prevMelNorm = null;
  let minDb = Infinity;
  let maxDb = -Infinity;

  const invFft = 1 / fftSize;
  const invFftSq = invFft * invFft;
  const numAcBins = Math.max(1, halfBins - 1);
  const mhCount = Math.max(1, b4000 - b1000 + 1);
  const coreCount = Math.max(1, b2200 - b300 + 1);

  for (let start = 0; start + frameSize <= n; start += hopSize) {
    let sumSq = 0;
    let rawSumSq = 0;
    let rawSumCube = 0;
    let rawSumQuad = 0;
    let zcr = 0;
    let diffSq = 0;
    let peakPos = -Infinity;
    let peakNeg = Infinity;
    let clipped = false;

    for (let j = 0; j < frameSize; j++) {
      const idx = start + j;
      const x = norm[idx];
      const raw = samples[idx];
      const raw2 = raw * raw;
      sumSq += x * x;
      rawSumSq += raw2;
      rawSumCube += raw2 * raw;
      rawSumQuad += raw2 * raw2;
      if (raw > peakPos) peakPos = raw;
      if (raw < peakNeg) peakNeg = raw;
      if (raw >= 0.995 || raw <= -0.995) clipped = true;
      if (j > 0) {
        const prev = norm[idx - 1];
        if ((x >= 0 && prev < 0) || (x < 0 && prev >= 0)) zcr++;
        const d = x - prev;
        diffSq += d * d;
      }
    }

    const rms = Math.sqrt(sumSq / frameSize);
    const rawRms = Math.sqrt(rawSumSq / frameSize);
    const rawAbsPeak = Math.max(Math.abs(peakPos), Math.abs(peakNeg));
    const frameCrest = rawRms > 1e-6 ? rawAbsPeak / rawRms : 0;
    const frameSkew = rawRms > 1e-6 ? Math.abs(rawSumCube / frameSize / (rawRms * rawRms * rawRms)) : 0;
    const rawRms4 = rawRms * rawRms * rawRms * rawRms;
    const frameKurt = rawRms4 > 1e-12 ? Math.min(100, rawSumQuad / frameSize / rawRms4) : 0;
    const rmsDb = 20 * Math.log10(Math.max(rms, 1e-6));
    const zcrRate = zcr / frameSize;
    const hfRatio = sumSq > 1e-8 ? Math.min(1, diffSq / (sumSq * 2.0)) : 0;

    // F0 & periodicity (FFT-accelerated parabolic autocorrelation)
    let f0 = 0;
    let periodicity = 0;
    let hnrDb = 0;
    if (rms > 0.04) {
      const est = estimateF0Parabolic(norm.subarray(start, start + frameSize), sampleRate, 55, 1000);
      periodicity = est.periodicity;
      hnrDb = est.hnrDb;
      if (periodicity >= 0.55 && rms > 0.05) {
        f0 = est.f0;
      }
    }
    const voiced = periodicity >= 0.55 && rms > 0.05;

    // Center STFT window on frame center and remove local DC before windowing
    const center = start + (frameSize >> 1);
    const winStart = center - (fftSize >> 1);
    const clStart = Math.max(0, winStart);
    const clEnd = Math.min(n, winStart + fftSize);
    let winMean = 0;
    for (let idx = clStart; idx < clEnd; idx++) winMean += norm[idx];
    winMean = clEnd > clStart ? winMean / (clEnd - clStart) : 0;

    for (let k = 0; k < fftSize; k++) {
      const idx = winStart + k;
      const sampleVal = idx >= 0 && idx < n ? norm[idx] - winMean : 0;
      re[k] = sampleVal * win[k];
      im[k] = 0;
    }
    fftRadix2(re, im);

    let totalPow = 0;
    let magSum = 0;
    let weightedFreqSum = 0;
    let logPowSum = 0;
    let mhLogSum = 0;
    let coreLogSum = 0;
    let domBin = 1;
    let domMag = 0;
    const accumulateSpec = rms > 0.02;

    powPrefix[0] = 0;
    for (let b = 0; b < halfBins; b++) {
      const rr = re[b];
      const ii = im[b];
      const p = (rr * rr + ii * ii) * invFftSq;
      const m = Math.sqrt(p);
      mag[b] = m;
      pow[b] = p;
      powPrefix[b + 1] = powPrefix[b] + p;

      let logP = -41.44653167389282; // Math.log(1e-18)
      if (b >= 1) {
        totalPow += p;
        magSum += m;
        weightedFreqSum += b * binHz * m;
        logP = Math.log(p + 1e-18);
        logPowSum += logP;
        if (b >= b1000 && b <= b4000) mhLogSum += logP;
        if (b >= b300 && b <= b2200) coreLogSum += logP;
        if (b >= minDomBin && m > domMag) {
          domMag = m;
          domBin = b;
        }
      }
      if (accumulateSpec) {
        meanPow[b] += p;
        if (p > peakPow[b]) peakPow[b] = p;
        meanLogMag[b] += 0.5 * (b >= 1 ? logP : Math.log(p + 1e-18));
      }
    }
    if (accumulateSpec) specFrameCount++;

    const domHz = domMag > 1e-9 ? domBin * binHz : 0;
    const spectralCentroidHz = magSum > 1e-12 ? weightedFreqSum / magSum : 0;

    // 85% and 99% spectral rolloff
    let spectralRolloffHz = 0;
    let rolloff99Hz = 0;
    if (totalPow > 1e-18) {
      const target = powPrefix[1] + totalPow * 0.85;
      const target99 = powPrefix[1] + totalPow * 0.99;
      for (let b = 1; b < halfBins; b++) {
        if (spectralRolloffHz === 0 && powPrefix[b + 1] >= target) {
          spectralRolloffHz = b * binHz;
        }
        if (powPrefix[b + 1] >= target99) {
          rolloff99Hz = b * binHz;
          break;
        }
      }
    }

    // Spectral flatness (geometric mean / arithmetic mean of power)
    const arithMeanPow = totalPow / numAcBins;
    const spectralFlatness =
      arithMeanPow > 1e-18
        ? Math.max(0, Math.min(1, Math.exp(logPowSum / numAcBins) / (arithMeanPow + 1e-18)))
        : 0;

    // Mid-high flatness (1000-4000 Hz) for F31 whisper guard & voiced core flatness (300-2200 Hz) for F55
    const mhPowSum = powPrefix[b4000 + 1] - powPrefix[b1000];
    const mhArith = mhPowSum / mhCount;
    const midHighFlatness =
      mhArith > 1e-18 ? Math.max(0, Math.min(1, Math.exp(mhLogSum / mhCount) / (mhArith + 1e-18))) : 0;
    const corePowSum = powPrefix[b2200 + 1] - powPrefix[b300];
    const coreArith = corePowSum / coreCount;
    const voicedCoreFlatness =
      coreArith > 1e-18
        ? Math.max(0, Math.min(1, Math.exp(coreLogSum / coreCount) / (coreArith + 1e-18)))
        : 0;

    // O(1) prefix-sum band energies
    const invTotalPow = totalPow > 1e-18 ? 1 / totalPow : 0;
    const harshnessRatio = (powPrefix[b5500 + 1] - powPrefix[b2500]) * invTotalPow;
    const lowBandRatio = (powPrefix[b250 + 1] - powPrefix[b60]) * invTotalPow;
    const subBassRatio = (powPrefix[b90 + 1] - powPrefix[b20]) * invTotalPow;
    const sibilanceRatio = (powPrefix[b10000 + 1] - powPrefix[b4500]) * invTotalPow;
    const boxyRatio = (powPrefix[b650 + 1] - powPrefix[b250]) * invTotalPow;
    const proximityBoomRatio = (powPrefix[b450 + 1] - powPrefix[b150]) * invTotalPow;
    const presenceRatio = (powPrefix[b5000 + 1] - powPrefix[b2000]) * invTotalPow;
    const midOnlyRatio = (powPrefix[b3400 + 1] - powPrefix[b300]) * invTotalPow;
    const lowWarmthRatio = (powPrefix[b300 + 1] - powPrefix[b80]) * invTotalPow;
    const highAirRatio = (powPrefix[b10000 + 1] - powPrefix[b3400]) * invTotalPow;
    const aliasingFloorRatio = (powPrefix[halfBins] - powPrefix[aliasStartBin]) * invTotalPow;
    const lowUnder600Pow = powPrefix[b600 + 1] - powPrefix[b60];
    const mid1k3k5Pow = powPrefix[b3500 + 1] - powPrefix[b1000];
    const lowToMidTiltDb = Math.max(
      -40,
      Math.min(40, 10 * Math.log10((lowUnder600Pow + 1e-12) / (mid1k3k5Pow + 1e-12)))
    );

    // v0.9 Live-vs-Synthetic anti-fog bands (dB relative to 80–11000 Hz active spectrum)
    const band80_11kPow = Math.max(1e-18, powPrefix[b11000 + 1] - powPrefix[b80]);
    const bodyBand80_200Db = 10 * Math.log10((powPrefix[b200 + 1] - powPrefix[b80]) / band80_11kPow + 1e-9);
    const hf4500_7000Db = 10 * Math.log10((powPrefix[b7000 + 1] - powPrefix[b4500]) / band80_11kPow + 1e-9);
    const hiBand2800_11000Db =
      10 * Math.log10((powPrefix[b11000 + 1] - powPrefix[b2800]) / band80_11kPow + 1e-9);

    // F66–F70 measurement bands (power density, so unequal widths stay comparable)
    const dens = (loBin, hiBin) => {
      const a = Math.max(1, Math.min(halfBins - 1, loBin));
      const b = Math.max(a, Math.min(halfBins - 1, hiBin));
      const width = Math.max(1, b - a + 1);
      return Math.max(0, powPrefix[b + 1] - powPrefix[a]) / width;
    };
    const hfAbove3kDb = 10 * Math.log10(dens(b3000, b8000) + 1e-18);
    const refDens = dens(b500, b1500);
    const relToRef = (d) => 10 * Math.log10((d + 1e-18) / (refDens + 1e-18));
    const peakDens = dens(b2800, b3800);
    const dipDens = dens(b4700, b5200);
    const peakShoulder = 0.5 * (dens(b1800, b2500) + dens(b4000, b4500));
    const dipShoulder = 0.5 * (dens(b4200, b4600) + dens(b5400, b6200));
    const resPeakRelDb = relToRef(peakDens);
    const resDipRelDb = relToRef(dipDens);
    const resPeakPromDb = 10 * Math.log10((peakDens + 1e-18) / (peakShoulder + 1e-18));
    const resDipDepthDb = 10 * Math.log10((dipShoulder + 1e-18) / (dipDens + 1e-18));

    // v0.9 F38 spectral kurtosis over 80–10000 Hz
    let specKurtosis = 0;
    const band80_10kPow = powPrefix[b10000 + 1] - powPrefix[b80];
    if (band80_10kPow > 1e-18) {
      let sumFP = 0;
      for (let b = b80; b <= b10000; b++) sumFP += b * binHz * pow[b];
      const pCent = sumFP / band80_10kPow;
      let varF = 0;
      let m4F = 0;
      for (let b = b80; b <= b10000; b++) {
        const pn = pow[b] / band80_10kPow;
        const df = b * binHz - pCent;
        const df2 = df * df;
        varF += df2 * pn;
        m4F += df2 * df2 * pn;
      }
      if (varF > 1) specKurtosis = Math.min(2000, m4F / (varF * varF));
    }

    // Top-1 peak energy share (domBin ± 2) for F20 STERILE_PURE_TONE
    const top1Lo = Math.max(1, domBin - 2);
    const top1Hi = Math.min(halfBins - 1, domBin + 2);
    const top1Share = (powPrefix[top1Hi + 1] - powPrefix[top1Lo]) * invTotalPow;

    // Piercing whistle peak in [2000, 6500] Hz (F15)
    let pPeakBin = b2000;
    let pPeakMag = 0;
    for (let b = b2000; b <= b6500; b++) {
      if (mag[b] > pPeakMag) {
        pPeakMag = mag[b];
        pPeakBin = b;
      }
    }
    let neighCount = 0;
    const nLo = Math.max(1, pPeakBin - 16);
    const nHi = Math.min(halfBins - 1, pPeakBin + 16);
    for (let b = nLo; b <= nHi; b++) {
      if (Math.abs(b - pPeakBin) > 3) {
        neighScratch[neighCount++] = mag[b];
      }
    }
    let localMedMag = 1e-9;
    if (neighCount > 0) {
      const sub = neighScratch.subarray(0, neighCount);
      sub.sort();
      localMedMag = sub[neighCount >> 1];
    }
    const piercingPromDb =
      pPeakMag > 1e-9 ? Math.max(0, 20 * Math.log10(pPeakMag / Math.max(localMedMag, 1e-9))) : 0;
    const pLo = Math.max(1, pPeakBin - 2);
    const pHi = Math.min(halfBins - 1, pPeakBin + 2);
    const piercingShare = (powPrefix[pHi + 1] - powPrefix[pLo]) * invTotalPow;
    const piercingHz = pPeakBin * binHz;

    // Mel spectrogram column + cosine spectral flux
    const melCol = new Float32Array(melBands);
    const melVec = new Float32Array(melBands);
    let melNormSq = 0;
    for (let m = 0; m < melBands; m++) {
      const band = melFb.bands[m];
      let e = 0;
      for (let b = band.startBin; b <= band.endBin; b++) {
        e += pow[b] * band.weights[b - band.startBin];
      }
      const db = Math.max(-100, 10 * Math.log10(Math.max(e, 1e-10)));
      melCol[m] = db;
      if (db < minDb) minDb = db;
      if (db > maxDb) maxDb = db;

      const v = Math.max(0, db + 90);
      melVec[m] = v;
      melNormSq += v * v;
    }

    const melNorm = Math.sqrt(melNormSq);
    let spectralFlux = 0;
    if (melNorm > 1e-9) {
      for (let m = 0; m < melBands; m++) melVec[m] /= melNorm;
      if (prevMelNorm !== null) {
        let dot = 0;
        for (let m = 0; m < melBands; m++) dot += melVec[m] * prevMelNorm[m];
        spectralFlux = Math.max(0, Math.min(1, 1 - dot));
      }
      prevMelNorm = melVec;
    } else {
      prevMelNorm = null;
    }

    const roughness = rms > 0.03 ? computeRoughness(mag, sampleRate, fftSize, 12) : 0;

    const timeSec = (start + frameSize * 0.5) / sampleRate;
    times.push(timeSec);
    dbMatrix.push(melCol);

    frames.push({
      timeSec,
      rms,
      rmsDb,
      peakPos: Number.isFinite(peakPos) ? peakPos : 0,
      peakNeg: Number.isFinite(peakNeg) ? peakNeg : 0,
      zcrRate,
      hfRatio,
      f0,
      domHz,
      periodicity,
      voiced,
      hnrDb,
      spectralCentroidHz,
      spectralRolloffHz,
      spectralFlatness,
      harshnessRatio,
      spectralFlux,
      envelopeCurvature: 0, // filled in post-pass
      clipped,
    });

    frameExtras.push({
      rawRms,
      lowBandRatio,
      subBassRatio,
      sibilanceRatio,
      boxyRatio,
      presenceRatio,
      midOnlyRatio,
      lowWarmthRatio,
      highAirRatio,
      aliasingFloorRatio,
      lowToMidTiltDb,
      midHighFlatness,
      top1Share,
      roughness,
      piercingPromDb,
      piercingShare,
      piercingHz,
      bodyBand80_200Db,
      hf4500_7000Db,
      hiBand2800_11000Db,
      frameCrest,
      frameSkew,
      frameKurt,
      specKurtosis,
      voicedCoreFlatness,
      rolloff99Hz,
      proximityBoomRatio,
      hfAbove3kDb,
      resPeakRelDb,
      resDipRelDb,
      resPeakPromDb,
      resDipDepthDb,
    });
  }

  // Active frames (exact v0.1 threshold)
  const maxRms = frames.reduce((m, f) => Math.max(m, f.rms), 0);
  const activeThresh = Math.max(0.03, maxRms * 0.12);
  const activeIndices = [];
  for (let i = 0; i < frames.length; i++) {
    if (frames[i].rms >= activeThresh) activeIndices.push(i);
  }

  // Second-difference envelope curvature |Δ²E|
  const normMaxRms = Math.max(maxRms, 1e-6);
  for (let i = 1; i + 1 < frames.length; i++) {
    frames[i].envelopeCurvature =
      Math.abs(frames[i + 1].rms - 2 * frames[i].rms + frames[i - 1].rms) / normMaxRms;
  }

  // Tail window (v0.1 formula, plus a short-peak guard). A nasal spike that owns
  // maxRms must not set the 65% line: smoothing it would move the reference later
  // and reclassify a pre-existing ending as a chop. Signals with no such spike
  // keep maxRms, so the v0.1 tail number is unchanged.
  let tailDecaySec = 0;
  let tailStartSec = 0;
  let tailEndSec = 0;
  let tailTruncatedAtEof = 0;
  if (activeIndices.length >= 3) {
    const lastActive = activeIndices[activeIndices.length - 1];
    const tailCheckLen = Math.min(n, Math.max(1, Math.round(sampleRate * 0.015)));
    let tailEndSq = 0;
    for (let i = n - tailCheckLen; i < n; i++) {
      tailEndSq += norm[i] * norm[i];
    }
    const tailEndRms = Math.sqrt(tailEndSq / tailCheckLen);
    if (tailEndRms >= activeThresh) {
      tailTruncatedAtEof = 1;
    }
    const tailRefRms = resolveTailRefRms(frames, maxRms);
    let highIdx = lastActive;
    for (let i = lastActive; i >= activeIndices[0]; i--) {
      if (frames[i].rms >= tailRefRms * 0.65) {
        highIdx = i;
        break;
      }
    }
    tailStartSec = frames[highIdx].timeSec;
    tailEndSec = frames[lastActive].timeSec;
    tailDecaySec = Math.max(0, tailEndSec - tailStartSec);
  }

  // Onsets, curvature spikes, valleys, clips
  const onsetEnv = new Float32Array(frames.length);
  let maxOnsetEnv = 0;
  for (let i = 1; i < frames.length; i++) {
    const rise = Math.max(0, frames[i].rms - frames[i - 1].rms) / normMaxRms;
    const val = rise + 0.5 * frames[i].spectralFlux;
    onsetEnv[i] = val;
    if (val > maxOnsetEnv) maxOnsetEnv = val;
  }
  const onsets = [];
  const minOnsetGapFrames = Math.max(1, Math.round(0.06 / hopSec));
  const onsetThresh = Math.max(0.08, maxOnsetEnv * 0.22);
  let lastOnsetFrame = -minOnsetGapFrames;
  for (let i = 1; i + 1 < frames.length; i++) {
    if (
      i - lastOnsetFrame >= minOnsetGapFrames &&
      frames[i].rms >= activeThresh * 0.8 &&
      onsetEnv[i] >= onsetThresh &&
      onsetEnv[i] >= onsetEnv[i - 1] &&
      onsetEnv[i] >= onsetEnv[i + 1]
    ) {
      onsets.push(frames[i].timeSec);
      lastOnsetFrame = i;
    }
  }

  const curvatureSpikes = [];
  const valleys = [];
  const clips = [];
  for (let i = 0; i < frames.length; i++) {
    if (frames[i].clipped) clips.push(frames[i].timeSec);
    if (
      i > 0 &&
      i + 1 < frames.length &&
      frames[i].envelopeCurvature >= 0.15 &&
      frames[i].envelopeCurvature >= frames[i - 1].envelopeCurvature &&
      frames[i].envelopeCurvature >= frames[i + 1].envelopeCurvature
    ) {
      curvatureSpikes.push(frames[i].timeSec);
    }
    if (
      i > 1 &&
      i + 2 < frames.length &&
      frames[i].rms < frames[i - 1].rms &&
      frames[i].rms <= frames[i + 1].rms
    ) {
      const leftPeak = Math.max(frames[i - 2].rms, frames[i - 1].rms);
      const rightPeak = Math.max(frames[i + 1].rms, frames[i + 2].rms);
      const localRef = Math.min(leftPeak, rightPeak);
      if (localRef >= activeThresh && frames[i].rms <= localRef * 0.7) {
        valleys.push(frames[i].timeSec);
      }
    }
  }

  // Finalize meanLogMag and build compact spectralSlice (up to 96 log-spaced bins)
  if (specFrameCount > 0) {
    for (let b = 0; b < halfBins; b++) {
      meanPow[b] /= specFrameCount;
      meanLogMag[b] /= specFrameCount;
    }
  }

  const sliceBins = Math.min(96, Math.max(1, halfBins - 1));
  const sliceFreqsHz = [];
  const sliceMeanDb = [];
  const slicePeakDb = [];
  const fLo = Math.max(20, binHz);
  const fHi = Math.min(12000, sampleRate * 0.5);
  for (let i = 0; i < sliceBins; i++) {
    const frac = sliceBins > 1 ? i / (sliceBins - 1) : 0;
    const hz = fLo * Math.pow(fHi / fLo, frac);
    const b = Math.max(1, Math.min(halfBins - 1, Math.round(hz / binHz)));
    sliceFreqsHz.push(roundTo(hz, 1));
    sliceMeanDb.push(roundTo(Math.max(-100, 10 * Math.log10(Math.max(meanPow[b], 1e-10))), 2));
    slicePeakDb.push(roundTo(Math.max(-100, 10 * Math.log10(Math.max(peakPow[b], 1e-10))), 2));
  }

  // Top spectral peaks from meanPow
  const rawSlicePeaks = [];
  for (let b = 2; b < halfBins - 1; b++) {
    if (meanPow[b] > 1e-10 && meanPow[b] > meanPow[b - 1] && meanPow[b] >= meanPow[b + 1]) {
      rawSlicePeaks.push({
        hz: roundTo(b * binHz, 1),
        db: roundTo(Math.max(-100, 10 * Math.log10(meanPow[b])), 2),
      });
    }
  }
  rawSlicePeaks.sort((a, b) => b.db - a.db);
  const slicePeaks = rawSlicePeaks.slice(0, 8);

  // Real-audio phase-space loop (tension vs breath)
  const phaseLoop = frames.map((f) => {
    const normRms = f.rms / normMaxRms;
    const tension = Math.max(0, Math.min(1, 0.5 * normRms + 0.5 * Math.min(1, f.hfRatio / 0.4)));
    const breath = Math.max(
      0,
      Math.min(1, normRms * (1 - f.harshnessRatio) * (1 - Math.min(1, f.envelopeCurvature * 2)))
    );
    return {
      t: roundTo(f.timeSec, 3),
      tension: roundTo(tension, 4),
      breath: roundTo(breath, 4),
    };
  });

  // Anomaly hotspots (sorted by severity desc, capped to top 6)
  const hotspots = [];
  const pushHotspot = (startSec, endSec, reason, severity) => {
    hotspots.push({
      startSec: roundTo(Math.max(0, startSec), 3),
      endSec: roundTo(Math.min(durationSec, Math.max(startSec + hopSec, endSec)), 3),
      reason,
      severity: roundTo(Math.max(0, Math.min(1, severity)), 3),
    });
  };

  // Attack spike hotspot
  let maxAttackSlope = 0;
  let maxAttackTimeSec = 0;
  for (let i = 1; i < frames.length; i++) {
    const slope = (frames[i].rms - frames[i - 1].rms) / normMaxRms;
    if (slope > maxAttackSlope) {
      maxAttackSlope = slope;
      maxAttackTimeSec = frames[i].timeSec;
    }
  }
  if (maxAttackSlope >= 0.45) {
    pushHotspot(maxAttackTimeSec - 0.03, maxAttackTimeSec + 0.05, "sharp_attack", Math.min(1, maxAttackSlope));
  }
  if (clips.length > 0) {
    pushHotspot(clips[0] - 0.02, clips[clips.length - 1] + 0.02, "clipping", Math.min(1, 0.6 + clips.length * 0.05));
  }

  // Harshness hotspot
  let maxHarsh = 0;
  let maxHarshTime = 0;
  for (const idx of activeIndices) {
    if (frames[idx].harshnessRatio > maxHarsh) {
      maxHarsh = frames[idx].harshnessRatio;
      maxHarshTime = frames[idx].timeSec;
    }
  }
  if (maxHarsh >= 0.35) {
    pushHotspot(maxHarshTime - 0.04, maxHarshTime + 0.04, "high_harshness", Math.min(1, maxHarsh));
  }

  // Curvature spike hotspot
  let maxCurv = 0;
  let maxCurvTime = 0;
  for (const idx of activeIndices) {
    if (frames[idx].envelopeCurvature > maxCurv) {
      maxCurv = frames[idx].envelopeCurvature;
      maxCurvTime = frames[idx].timeSec;
    }
  }
  if (maxCurv >= 0.25) {
    pushHotspot(maxCurvTime - 0.03, maxCurvTime + 0.03, "envelope_curvature_spike", Math.min(1, maxCurv));
  }

  hotspots.sort((a, b) => b.severity - a.severity);

  const profile = {
    sampleRate,
    durationSec: roundTo(durationSec, 3),
    fftSize,
    hopSize,
    frames,
    spectrogram: {
      times,
      freqsHz: melFb.centerFreqsHz,
      dbMatrix,
      minDb: Number.isFinite(minDb) ? roundTo(minDb, 2) : -100,
      maxDb: Number.isFinite(maxDb) ? roundTo(maxDb, 2) : 0,
    },
    spectralSlice: {
      freqsHz: sliceFreqsHz,
      meanDb: sliceMeanDb,
      peakDb: slicePeakDb,
      peaks: slicePeaks,
    },
    markers: {
      onsets,
      curvatureSpikes,
      valleys,
      clips,
      tailWindow: {
        startSec: roundTo(tailStartSec, 3),
        endSec: roundTo(tailEndSec, 3),
      },
      hotspots: hotspots.slice(0, 6),
    },
    phaseLoop,
  };

  return {
    profile,
    samples,
    norm,
    n,
    sampleRate,
    durationSec,
    fftSize,
    hopSize,
    hopSec,
    peak,
    clipCount,
    maxSampleJump,
    dcOffset,
    dcToRmsRatio,
    exactFlatRatio,
    clippedPeakCycles,
    diffSqAll,
    maxRawDiff,
    maxRawDiffIdx,
    maxRms,
    activeThresh,
    activeIndices,
    maxAttackSlope,
    maxAttackTimeSec,
    tailDecaySec,
    tailStartSec,
    tailTruncatedAtEof,
    frameExtras,
    meanLogMag,
    specFrameCount,
  };
}

/**
 * Extract full AudioProfile (frames, Mel spectrogram, spectral slice, markers, phase loop).
 *
 * @param {Float32Array|ArrayLike<number>} samples
 * @param {number} sampleRate
 * @param {{ fftSize?: number, hopMs?: number, melBands?: number, fMin?: number, fMax?: number, channels?: Float32Array[] }} [opts]
 */
export function extractAudioProfile(samples, sampleRate, opts = {}) {
  return runCoreAnalysis(samples, sampleRate, opts).profile;
}

function medianOf(sorted) {
  if (!sorted.length) return 0;
  const mid = sorted.length >> 1;
  if (sorted.length % 2) return sorted[mid];
  return 0.5 * (sorted[mid - 1] + sorted[mid]);
}

/**
 * F66–F70 scalars. Rise time ignores the single sharpest onset. Burst contrast
 * keeps the softest burst, not a later boundary maximum.
 */
function computePhraseMeasures(norm, sampleRate, frames, frameExtras, maxRms) {
  const empty = {
    voiceAttackMs: 0,
    voiceAttackCount: 0,
    voiceAttackSharpestMs: 0,
    voiceAttackTimeSec: 0,
    burstVowelHfDeltaDb: 0,
    burstVowelHfCount: 0,
    burstVowelHfTimeSec: 0,
    nasalPeakPromDb: 0,
    nasalPeakCount: 0,
    nasalPeakTimeSec: 0,
    resPeakRelDb: 0,
    resPeakPromDb: 0,
    resDipRelDb: 0,
    resDipDepthDb: 0,
    resBandCount: 0,
  };
  if (!norm || norm.length < 32 || !frames.length || frameExtras.length !== frames.length) return empty;

  const rises = [];
  if (sampleRate >= 1000 && norm.length >= sampleRate * 0.05) {
    const win = Math.max(1, Math.round(sampleRate * 0.008));
    const hop = Math.max(1, Math.round(sampleRate * 0.002));
    const rawEnv = [];
    const times = [];
    for (let i = 0; i + win <= norm.length; i += hop) {
      let s = 0;
      const end = i + win;
      for (let j = i; j < end; j++) {
        const x = norm[j];
        s += x * x;
      }
      rawEnv.push(Math.sqrt(s / win));
      times.push((i + win * 0.5) / sampleRate);
    }
    // Zero-phase [0.25, 0.5, 0.25] binomial smoothing suppresses sub-period glottal window ripple while preserving >=4 ms attacks
    const env = rawEnv.map((v, i) =>
      i > 0 && i + 1 < rawEnv.length ? 0.25 * rawEnv[i - 1] + 0.5 * v + 0.25 * rawEnv[i + 1] : v
    );
    let envMax = 0;
    for (let i = 0; i < env.length; i++) if (env[i] > envMax) envMax = env[i];
    const dt = hop / sampleRate;
    const minGap = Math.max(1, Math.round(0.06 / dt));
    const peakRad = Math.max(2, Math.round(0.012 / dt));
    const lookback = Math.max(1, Math.round(0.28 / dt));
    let lastPeak = -minGap;
    if (envMax >= 1e-4) {
      for (let i = peakRad; i + peakRad < env.length; i++) {
        if (i - lastPeak < minGap) continue;
        const e = env[i];
        if (e < envMax * 0.22) continue;
        // First sample reaching the local crest over ±12 ms (ignores 3 ms glottal ripples mid-ramp while preserving flat-top trapezoids)
        let isLocalMax = e > env[i - 1] && e >= env[i + 1];
        if (isLocalMax) {
          for (let r = 2; r <= peakRad; r++) {
            if (env[i - r] > e || env[i + r] > e) {
              isLocalMax = false;
              break;
            }
          }
        }
        if (!isLocalMax) continue;
        // Walk back to the true onset valley without stalling on 1-hop glottal-cycle ripple,
        // stopping only if we hit the falling slope of an earlier syllable peak.
        const minIdx = Math.max(lastPeak >= 0 ? lastPeak + 1 : 0, i - lookback);
        let v = i;
        let bestVal = e;
        for (let k = i - 1; k >= minIdx; k--) {
          const ek = env[k];
          if (ek <= bestVal) {
            bestVal = ek;
            v = k;
          } else if (ek > bestVal + Math.max(envMax * 0.06, (e - bestVal) * 0.14)) {
            break;
          }
        }
        const valley = bestVal;
        const span = e - valley;
        // Require a genuine attack from silence or consonant dip (valley <= 0.45 * peak),
        // rejecting mid-vowel harmonic/formant beating inside already-loud sustained voicing.
        if (span < envMax * 0.18 || valley > e * 0.45) continue;
        const lo = valley + 0.1 * span;
        const hi = valley + 0.9 * span;
        let i10 = v;
        let i90 = i;
        for (let k = v; k <= i; k++) {
          if (env[k] >= lo) {
            i10 = k;
            break;
          }
        }
        for (let k = v; k <= i; k++) {
          if (env[k] >= hi) {
            i90 = k;
            break;
          }
        }
        const riseMs = Math.max(0, (times[i90] - times[i10]) * 1000);
        if (riseMs < 1 || riseMs > 250) continue;
        rises.push({ ms: riseMs, t: times[i] });
        lastPeak = i;
      }
    }
  }

  let voiceAttackMs = 0;
  let voiceAttackCount = 0;
  let voiceAttackSharpestMs = 0;
  let voiceAttackTimeSec = 0;
  if (rises.length) {
    const byRise = rises.slice().sort((a, b) => a.ms - b.ms);
    voiceAttackSharpestMs = byRise[0].ms;
    const kept = rises.length >= 2 ? byRise.slice(1) : byRise;
    const ms = kept.map((r) => r.ms).sort((a, b) => a - b);
    voiceAttackMs = medianOf(ms);
    voiceAttackCount = kept.length;
    voiceAttackTimeSec = kept[kept.length >> 1].t;
  }

  const bursts = [];
  for (let i = 2; i + 2 < frames.length; i++) {
    const hf = frameExtras[i].hfAbove3kDb;
    if (!(hf > frameExtras[i - 1].hfAbove3kDb && hf >= frameExtras[i + 1].hfAbove3kDb)) continue;
    if (frames[i].voiced) continue;
    // A burst 20 dB under the loudest later boundary is still a burst. Do not
    // gate on the global maximum or that boundary hides it.
    if (frames[i].rms < 0.008) continue;
    if (hf < frameExtras[i - 1].hfAbove3kDb + 1.5) continue;
    const t0 = frames[i].timeSec;
    let vSum = 0;
    let vN = 0;
    for (let j = i + 1; j < frames.length; j++) {
      const dtj = frames[j].timeSec - t0;
      if (dtj > 0.12) break;
      if (dtj >= 0.015 && frames[j].voiced && frames[j].rms >= frames[i].rms * 0.25) {
        vSum += frameExtras[j].hfAbove3kDb;
        vN++;
      }
    }
    if (vN < 2) continue;
    bursts.push({ t: t0, deltaDb: hf - vSum / vN });
  }
  let burstVowelHfDeltaDb = 0;
  let burstVowelHfCount = 0;
  let burstVowelHfTimeSec = 0;
  if (bursts.length) {
    let soft = bursts[0];
    for (const b of bursts) if (b.deltaDb < soft.deltaDb) soft = b;
    burstVowelHfDeltaDb = soft.deltaDb;
    burstVowelHfCount = bursts.length;
    burstVowelHfTimeSec = soft.t;
  }

  const nasals = [];
  const dtFrame = frames.length >= 2 ? Math.max(1e-4, frames[1].timeSec - frames[0].timeSec) : 0.01;
  const nasalHalf = Math.max(2, Math.round(0.12 / dtFrame));
  for (let i = 2; i + 2 < frames.length; i++) {
    const r = frames[i].rms;
    if (!(r > frames[i - 1].rms && r >= frames[i + 1].rms && r > frames[i - 2].rms && r >= frames[i + 2].rms)) {
      continue;
    }
    if (!frames[i].voiced || frames[i].spectralCentroidHz > 1800) continue;
    if (r < Math.max(0.03, maxRms * 0.2)) continue;
    const level = r * 0.7;
    let left = i;
    while (left > 0 && frames[left - 1].rms >= level) left--;
    let right = i;
    while (right + 1 < frames.length && frames[right + 1].rms >= level) right++;
    const widthSec = frames[right].timeSec - frames[left].timeSec;
    if (widthSec > 0.08) continue;
    const neigh = [];
    const j0 = Math.max(0, i - nasalHalf);
    const j1 = Math.min(frames.length - 1, i + nasalHalf);
    for (let j = j0; j <= j1; j++) {
      if (j < left || j > right) neigh.push(frames[j].rms);
    }
    if (neigh.length < 3) continue;
    const loud = [];
    for (let k = 0; k < neigh.length; k++) if (neigh[k] >= 0.02) loud.push(neigh[k]);
    const refPool = loud.length >= 2 ? loud : neigh;
    refPool.sort((a, b) => a - b);
    const med = refPool[refPool.length >> 1];
    if (!(med > 1e-4)) continue;
    const promDb = 20 * Math.log10(r / med);
    if (promDb < 1) continue;
    nasals.push({ t: frames[i].timeSec, promDb });
  }
  let nasalPeakPromDb = 0;
  let nasalPeakCount = 0;
  let nasalPeakTimeSec = 0;
  if (nasals.length) {
    let best = nasals[0];
    for (const p of nasals) if (p.promDb > best.promDb) best = p;
    nasalPeakPromDb = best.promDb;
    nasalPeakCount = nasals.length;
    nasalPeakTimeSec = best.t;
  }

  let peakSum = 0;
  let promSum = 0;
  let dipRelSum = 0;
  let dipDepthSum = 0;
  let resN = 0;
  for (let i = 0; i < frames.length; i++) {
    if (!frames[i].voiced || frames[i].rms < Math.max(0.03, maxRms * 0.2)) continue;
    const ex = frameExtras[i];
    if (!Number.isFinite(ex.resPeakRelDb) || !Number.isFinite(ex.resDipDepthDb)) continue;
    peakSum += ex.resPeakRelDb;
    promSum += ex.resPeakPromDb;
    dipRelSum += ex.resDipRelDb;
    dipDepthSum += ex.resDipDepthDb;
    resN++;
  }

  return {
    voiceAttackMs,
    voiceAttackCount,
    voiceAttackSharpestMs,
    voiceAttackTimeSec,
    burstVowelHfDeltaDb,
    burstVowelHfCount,
    burstVowelHfTimeSec,
    nasalPeakPromDb,
    nasalPeakCount,
    nasalPeakTimeSec,
    resPeakRelDb: resN ? peakSum / resN : 0,
    resPeakPromDb: resN ? promSum / resN : 0,
    resDipRelDb: resN ? dipRelSum / resN : 0,
    resDipDepthDb: resN ? dipDepthSum / resN : 0,
    resBandCount: resN,
  };
}

/**
 * Extract all 16 v0.1 scalar features + all new scalar features for F7–F32.
 * Every returned scalar is guaranteed to be a finite number (never NaN or Infinity).
 *
 * @param {Float32Array|ArrayLike<number>} samples
 * @param {number} sampleRate
 * @param {{ fftSize?: number, hopMs?: number, melBands?: number, fMin?: number, fMax?: number, channels?: Float32Array[] }} [opts]
 */

function quantileSorted(sorted, q) {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * q;
  const base = pos | 0;
  const rest = pos - base;
  return base + 1 < sorted.length ? sorted[base] + rest * (sorted[base + 1] - sorted[base]) : sorted[base];
}

/**
 * F71–F74 distributional legato & source-continuity measures across all boundaries in the clip.
 */
function computeLegatoMeasures(frames, frameExtras, dbMat, maxRms, norm = null, sampleRate = 0) {
  const empty = {
    seamStepP85Db: 0,
    seamStepMedDb: 0,
    seamStepCount: 0,
    seamPairCount: 0,
    seamWorstTimeSec: 0,
    cvHandoffP75Db: 0,
    cvHandoffMedDb: 0,
    cvHandoffCrestP75: 0,
    cvHandoffCount: 0,
    cvHandoffRoughCount: 0,
    cvHandoffWorstTimeSec: 0,
    sonorantGateP85Db: 0,
    sonorantGateMedDb: 0,
    sonorantCliffCount: 0,
    sonorantFrameCount: 0,
    sonorantWorstTimeSec: 0,
    agcEffortSlopeDbPerSt: 1.5,
    agcOpposeRatio: 0,
    agcSwayP80Db: 0,
    agcVoicedF0StdSemi: 0,
    agcVoicedFrameCount: 0,
    agcWorstTimeSec: 0,
  };
  if (!Array.isArray(frames) || frames.length < 6 || !Array.isArray(dbMat) || dbMat.length !== frames.length) {
    return empty;
  }
  const nBands = dbMat[0]?.length || 0;
  if (nBands < 38) return empty;

  const activeThr = Math.max(0.03, maxRms * 0.14);
  const dtFrame = frames.length >= 2 ? Math.max(1e-3, frames[1].timeSec - frames[0].timeSec) : 0.01;
  const minEventGap = Math.max(2, Math.round(0.04 / dtFrame));

  // Precompute oral (0.8–3.2 kHz) vs low pharyngeal/nasal murmur (0.18–0.55 kHz) balance per frame
  const bOralHi = Math.min(nBands - 1, 34);
  const nOral = bOralHi - 16 + 1;
  const oralBandDb = new Float64Array(frames.length);
  const murmurBandDb = new Float64Array(frames.length);
  const oralMinusMurmur = new Float64Array(frames.length);
  const voicedMurmList = [];
  for (let i = 0; i < frames.length; i++) {
    const col = dbMat[i];
    let oral = 0;
    let murm = 0;
    for (let m = 16; m <= bOralHi; m++) oral += col[m];
    for (let m = 4; m <= 11; m++) murm += col[m];
    oralBandDb[i] = oral / nOral;
    murmurBandDb[i] = murm / 8;
    oralMinusMurmur[i] = oralBandDb[i] - murmurBandDb[i];
    if (frames[i].voiced && frames[i].rms >= activeThr * 0.5) voicedMurmList.push(murmurBandDb[i]);
  }
  const murmMedDb = voicedMurmList.length
    ? quantileSorted(voicedMurmList.slice().sort((a, b) => a - b), 0.5)
    : -30;

  // Optional >2.5 kHz 1st-order high-pass waveform for sub-frame C->V impulse crest measurement (v0.13.1)
  let hp2k5 = null;
  if (norm && norm.length >= 64 && sampleRate >= 8000) {
    hp2k5 = new Float32Array(norm.length);
    const rc = 1 / (2 * Math.PI * 2500);
    const dt = 1 / sampleRate;
    const alpha = rc / (rc + dt);
    let y = 0;
    let xPrev = 0;
    for (let s = 0; s < norm.length; s++) {
      const x = norm[s];
      y = alpha * (y + x - xPrev);
      xPrev = x;
      hp2k5[s] = y;
    }
  }
  const measureSubframeCrest = (centerSec) => {
    if (!hp2k5) return 0;
    const i0 = Math.max(0, Math.round((centerSec - 0.028) * sampleRate));
    const i1 = Math.min(hp2k5.length, Math.round((centerSec + 0.028) * sampleRate));
    if (i1 - i0 < 16) return 0;
    let pk = 0;
    let pkIdx = i0;
    for (let k = i0; k < i1; k++) {
      const a = Math.abs(hp2k5[k]);
      if (a > pk) {
        pk = a;
        pkIdx = k;
      }
    }
    if (pk <= 1e-5) return 0;
    // Local ±4 ms (8 ms total, ~2 glottal periods) RMS around the peak eliminates slow onset-ramp inflation
    const halfLoc = Math.max(8, Math.round(0.004 * sampleRate));
    const l0 = Math.max(0, pkIdx - halfLoc);
    const l1 = Math.min(hp2k5.length, pkIdx + halfLoc);
    let sq = 0;
    for (let k = l0; k < l1; k++) sq += hp2k5[k] * hp2k5[k];
    const locRms = Math.sqrt(sq / Math.max(1, l1 - l0));
    return locRms > 1e-6 ? pk / locRms : 0;
  };

  // --- F71: Voiced inter-phoneme formant + envelope seam step distribution (stratified v0.13.1) ---
  // Excludes frames straddling an unvoiced boundary and scales smooth apical consonant constrictions
  // (oralMinusMurmur < -4.5 dB with steady murmur) by anatomical dorsum/apex speed ratio (0.68; Löfqvist & Gracco 1999).
  const rawShapeStep = new Float64Array(frames.length);
  const bHiFormant = Math.min(nBands - 1, 36);
  const nFormantBands = bHiFormant - 6 + 1;
  for (let i = 1; i < frames.length; i++) {
    if (!frames[i - 1].voiced || !frames[i].voiced) continue;
    const c0 = dbMat[i - 1];
    const c1 = dbMat[i];
    let mu0 = 0;
    let mu1 = 0;
    for (let m = 6; m <= bHiFormant; m++) {
      mu0 += c0[m];
      mu1 += c1[m];
    }
    mu0 /= nFormantBands;
    mu1 /= nFormantBands;
    let sStep = 0;
    for (let m = 6; m <= bHiFormant; m++) sStep += Math.abs((c1[m] - mu1) - (c0[m] - mu0));
    rawShapeStep[i] = sStep / nFormantBands;
  }

  const seamTrack = new Float64Array(frames.length);
  const seamValid = new Uint8Array(frames.length);
  let validPairCount = 0;
  let seamStepCount = 0;
  let lastSeamIdx = -minEventGap;
  let worstSeam = 0;
  let seamWorstTimeSec = 0;

  for (let i = 1; i < frames.length; i++) {
    const f0 = frames[i - 1];
    const f1 = frames[i];
    if (!f0.voiced || !f1.voiced || f0.rms < activeThr || f1.rms < activeThr) continue;
    // Exclude frames immediately adjacent to an unvoiced obstruent closure/release (handled by F72)
    if ((i >= 2 && !frames[i - 2].voiced) || (i + 1 < frames.length && !frames[i + 1].voiced)) continue;

    const envStep = Math.abs(f1.rmsDb - f0.rmsDb);
    let stepDb = rawShapeStep[i] + 0.3 * envStep;

    // Apical/labial consonant constriction stratification: in voiced closures/taps where low murmur dominates
    // and transition is shared with neighboring frame (not an isolated 1-frame step spike), scale by 0.68
    const minBal = Math.min(oralMinusMurmur[i - 1], oralMinusMurmur[i]);
    if (minBal < -3.5 && Math.abs(murmurBandDb[i] - murmurBandDb[i - 1]) <= 3.5) {
      const neighborMax = Math.max(i >= 2 ? rawShapeStep[i - 1] : 0, i + 1 < frames.length ? rawShapeStep[i + 1] : 0);
      if (neighborMax >= 0.42 * rawShapeStep[i]) {
        const constrW = clamp01((-3.5 - minBal) / 5.0);
        stepDb *= 1 - 0.32 * constrW;
      }
    }

    seamTrack[i] = stepDb;
    seamValid[i] = 1;
    validPairCount++;
    if (stepDb >= 3.6 && i - lastSeamIdx >= minEventGap) {
      seamStepCount++;
      lastSeamIdx = i;
    }
    if (stepDb > worstSeam) {
      worstSeam = stepDb;
      seamWorstTimeSec = f1.timeSec;
    }
  }
  const seamWin = Math.max(3, Math.round(0.05 / dtFrame));
  const seamPeaks = [];
  for (let start = 1; start < frames.length; start += seamWin) {
    let pk = -1;
    const end = Math.min(frames.length, start + seamWin);
    for (let i = start; i < end; i++) {
      if (seamValid[i] && seamTrack[i] > pk) pk = seamTrack[i];
    }
    if (pk >= 0) seamPeaks.push(pk);
  }
  const seamSorted = seamPeaks.sort((a, b) => a - b);

  // --- F72: Consonant <-> Vowel handoff shock distribution + sub-frame >2.5 kHz crest shock (v0.13.1) ---
  const handoffs = [];
  const crestVals = [];
  const lookFramesBack = Math.max(2, Math.round(0.045 / dtFrame));
  const lookVowelFwd = Math.max(3, Math.round(0.065 / dtFrame));
  const lookVowelNear = Math.max(6, Math.round(0.19 / dtFrame));
  let lastHandoffIdx = -minEventGap;

  // (a) Direct unvoiced-consonant -> voiced-vowel handoffs
  for (let i = 2; i + 2 < frames.length; i++) {
    if (i - lastHandoffIdx < minEventGap) continue;
    if (!(!frames[i - 1].voiced && frames[i].voiced && frames[i + 1].voiced)) continue;
    if (frames[i].rms < activeThr * 0.5) continue;

    let maxObstrHf = -120;
    let hasObstr = false;
    for (let k = Math.max(0, i - lookFramesBack); k < i; k++) {
      if (!frames[k].voiced && frames[k].rms >= 0.006) {
        hasObstr = true;
        const hf = frameExtras[k].hfAbove3kDb;
        if (Number.isFinite(hf) && hf > maxObstrHf) maxObstrHf = hf;
      }
    }
    if (!hasObstr || !Number.isFinite(maxObstrHf) || maxObstrHf <= -110) continue;

    let vHfSum = 0;
    let vN = 0;
    for (let k = i + 1; k <= Math.min(frames.length - 1, i + lookVowelFwd); k++) {
      if (frames[k].voiced && frames[k].rms >= activeThr * 0.6) {
        vHfSum += frameExtras[k].hfAbove3kDb;
        vN++;
      }
    }
    if (vN < 2) continue;
    const hfExcess = Math.max(0, maxObstrHf - vHfSum / vN);
    const bHi = Math.min(nBands - 1, 34);
    const tiltJump = Math.abs((dbMat[i][bHi] - dbMat[i][16]) - (dbMat[i - 1][bHi] - dbMat[i - 1][16]));
    const levelStep = Math.abs(frames[i].rmsDb - frames[i - 1].rmsDb);
    const crest = measureSubframeCrest(frames[i].timeSec);
    if (crest > 0) crestVals.push(crest);
    const crestShockDb = crest > 4.65 ? 1.45 * 20 * Math.log10(crest / 4.65) : 0;
    const shockDb = 0.6 * hfExcess + 0.22 * tiltJump + 0.22 * levelStep + crestShockDb;
    handoffs.push({ t: frames[i].timeSec, idx: i, shockDb });
    lastHandoffIdx = i;
  }

  // (b) Standalone unvoiced stop/affricate bursts (including devoiced morae like き/し/す)
  for (let i = 2; i + 2 < frames.length; i++) {
    if (frames[i].voiced || frames[i].rms < 0.008) continue;
    const hf = frameExtras[i].hfAbove3kDb;
    if (!(hf > frameExtras[i - 1].hfAbove3kDb + 1.5 && hf >= frameExtras[i + 1].hfAbove3kDb)) continue;
    if (handoffs.some((h) => Math.abs(h.idx - i) <= Math.max(2, Math.round(0.03 / dtFrame)))) continue;
    let vHfSum = 0;
    let vN = 0;
    for (let k = Math.max(0, i - lookVowelNear); k <= Math.min(frames.length - 1, i + lookVowelNear); k++) {
      if (Math.abs(k - i) < 2) continue;
      if (frames[k].voiced && frames[k].rms >= activeThr * 0.6) {
        vHfSum += frameExtras[k].hfAbove3kDb;
        vN++;
      }
    }
    if (vN < 2) continue;
    const hfExcess = Math.max(0, hf - vHfSum / vN);
    const crest = measureSubframeCrest(frames[i].timeSec);
    if (crest > 0) crestVals.push(crest);
    const crestShockDb = crest > 4.65 ? 1.25 * 20 * Math.log10(crest / 4.65) : 0;
    const shockDb = 0.75 * hfExcess + 0.2 * Math.abs(frames[i].rmsDb - frames[i - 1].rmsDb) + crestShockDb;
    handoffs.push({ t: frames[i].timeSec, idx: i, shockDb });
  }

  const hoSorted = handoffs.map((h) => h.shockDb).sort((a, b) => a - b);
  const crestSorted = crestVals.slice().sort((a, b) => a - b);
  let cvHandoffRoughCount = 0;
  let worstHo = 0;
  let cvHandoffWorstTimeSec = 0;
  for (const h of handoffs) {
    if (h.shockDb >= 9.5) cvHandoffRoughCount++;
    if (h.shockDb > worstHo) {
      worstHo = h.shockDb;
      cvHandoffWorstTimeSec = h.t;
    }
  }

  // --- F73: Voiced sonorant oral-to-murmur gate cliff distribution (v0.13.1 calibration) ---
  // 1) Requires 5-frame interior voiced span (i-2..i+2 voiced) so pre/post voiceless obstruent closures
  //    (e.g. た->し, と->き) do not leak into sonorant gate cliffs.
  // 2) Nasal-murmur continuity compensation (Dang, Honda & Suzuki 1994): when low-frequency nasal/pharyngeal
  //    murmur (0.18–0.55 kHz) stays unbroken across the 20 ms window AND the oral attenuation progresses
  //    across both 10 ms halves (smooth C¹ alveolar/labial contact rather than a 1-frame binary cliff),
  //    credits continuous murmur coupling so crisp /n, m, r/ seals are not penalized relative to slurred approximants.
  const sonVals = [];
  const sonGateTrack = new Float64Array(frames.length);
  let worstSon = 0;
  let sonorantWorstTimeSec = 0;
  for (let i = 2; i + 2 < frames.length; i++) {
    if (
      !frames[i - 2].voiced ||
      !frames[i - 1].voiced ||
      !frames[i].voiced ||
      !frames[i + 1].voiced ||
      !frames[i + 2].voiced
    ) {
      continue;
    }
    if (
      frames[i - 1].rms < activeThr * 0.6 ||
      frames[i].rms < activeThr * 0.45 ||
      frames[i + 1].rms < activeThr * 0.6
    ) {
      continue;
    }
    const dBal20ms = Math.abs(oralMinusMurmur[i + 1] - oralMinusMurmur[i - 1]);
    const dRms20ms = Math.abs(frames[i + 1].rmsDb - frames[i - 1].rmsDb);
    let gateDb = dBal20ms + 0.45 * dRms20ms;

    const d10a = Math.abs(oralMinusMurmur[i] - oralMinusMurmur[i - 1]);
    const d10b = Math.abs(oralMinusMurmur[i + 1] - oralMinusMurmur[i]);
    const stepConc = Math.max(d10a, d10b) / Math.max(1e-6, d10a + d10b);
    const dMurm20ms = Math.abs(murmurBandDb[i + 1] - murmurBandDb[i - 1]);
    const minMurm = Math.min(murmurBandDb[i - 1], murmurBandDb[i], murmurBandDb[i + 1]);
    if (minMurm >= murmMedDb - 7.5 && dMurm20ms <= 3.8 && stepConc < 0.72) {
      const c1Factor = 0.54 + 0.46 * clamp01((stepConc - 0.50) / 0.22);
      gateDb *= c1Factor;
    }

    sonVals.push(gateDb);
    sonGateTrack[i] = gateDb;
    if (gateDb > worstSon) {
      worstSon = gateDb;
      sonorantWorstTimeSec = frames[i].timeSec;
    }
  }
  let sonorantCliffCount = 0;
  let lastCliffIdx = -minEventGap;
  for (let i = 2; i + 2 < frames.length; i++) {
    const g = sonGateTrack[i];
    if (g >= 7.2 && g >= sonGateTrack[i - 1] && g >= sonGateTrack[i + 1] && i - lastCliffIdx >= minEventGap) {
      sonorantCliffCount++;
      lastCliffIdx = i;
    }
  }
  const sonWin = Math.max(3, Math.round(0.05 / dtFrame));
  const sonPeaks = [];
  for (let start = 2; start + 2 < frames.length; start += sonWin) {
    let pk = -1;
    const end = Math.min(frames.length - 2, start + sonWin);
    for (let i = start; i < end; i++) {
      if (sonGateTrack[i] > 0 && sonGateTrack[i] > pk) pk = sonGateTrack[i];
    }
    if (pk > 0) sonPeaks.push(pk);
  }
  const sonSorted = sonPeaks.sort((a, b) => a - b);

  // --- F74: Post-AGC / effort-loudness decoupling sway (Titze 1989 scalar-gain invariance) ---
  const vIdx = [];
  const agcThr = Math.max(0.03, maxRms * 0.16);
  for (let i = 0; i < frames.length; i++) {
    if (frames[i].voiced && frames[i].f0 >= 85 && frames[i].rms >= agcThr) vIdx.push(i);
  }
  let agcEffortSlopeDbPerSt = 1.5;
  let agcOpposeRatio = 0;
  let agcSwayP80Db = 0;
  let agcVoicedF0StdSemi = 0;
  let agcWorstTimeSec = 0;

  if (vIdx.length >= 16) {
    const f0Med = quantileSorted(
      vIdx.map((i) => frames[i].f0).sort((a, b) => a - b),
      0.5
    );
    const stRaw = new Float64Array(vIdx.length);
    const tiltRaw = new Float64Array(vIdx.length);
    const lvRaw = new Float64Array(vIdx.length);
    const tArr = new Float64Array(vIdx.length);
    const bTiltHi = Math.min(nBands - 1, 34);
    const nTiltHi = bTiltHi - 14 + 1;

    for (let k = 0; k < vIdx.length; k++) {
      const i = vIdx[k];
      stRaw[k] = 12 * Math.log2(frames[i].f0 / f0Med);
      const col = dbMat[i];
      let hi = 0;
      let lo = 0;
      for (let m = 14; m <= bTiltHi; m++) hi += col[m];
      for (let m = 5; m <= 12; m++) lo += col[m];
      tiltRaw[k] = hi / nTiltHi - lo / 8;
      lvRaw[k] = frames[i].rmsDb;
      tArr[k] = frames[i].timeSec;
    }

    const smContig = (arr) => {
      const out = new Float64Array(arr.length);
      for (let k = 0; k < arr.length; k++) {
        let s = arr[k];
        let c = 1;
        if (k > 0 && tArr[k] - tArr[k - 1] <= dtFrame * 2.5) {
          s += arr[k - 1];
          c++;
        }
        if (k + 1 < arr.length && tArr[k + 1] - tArr[k] <= dtFrame * 2.5) {
          s += arr[k + 1];
          c++;
        }
        out[k] = s / c;
      }
      return out;
    };

    const st = smContig(stRaw);
    const tilt = smContig(tiltRaw);
    const lv = smContig(lvRaw);

    let muSt = 0;
    let muLv = 0;
    for (let k = 0; k < st.length; k++) {
      muSt += st[k];
      muLv += lv[k];
    }
    muSt /= st.length;
    muLv /= lv.length;

    let covSL = 0;
    let varS = 0;
    for (let k = 0; k < st.length; k++) {
      const ds = st[k] - muSt;
      const dl = lv[k] - muLv;
      covSL += ds * dl;
      varS += ds * ds;
    }
    agcVoicedF0StdSemi = Math.sqrt(varS / st.length);
    if (varS > 1e-3) agcEffortSlopeDbPerSt = covSL / varS;

    const stepFrames = Math.max(2, Math.round(0.04 / dtFrame));
    const maxContigSpan = stepFrames * dtFrame * 1.65;
    const swayVals = [];
    let opposeCnt = 0;
    let stepCnt = 0;
    let worstSway = 0;

    for (let k = stepFrames; k < st.length; k++) {
      if (tArr[k] - tArr[k - stepFrames] > maxContigSpan) continue;
      const dSt = st[k] - st[k - stepFrames];
      const dTilt = tilt[k] - tilt[k - stepFrames];
      const dPhys = 0.72 * dSt + 0.18 * dTilt;
      const dLv = lv[k] - lv[k - stepFrames];
      if (Math.abs(dPhys) < 0.6 && Math.abs(dLv) < 0.6) continue;
      stepCnt++;
      const gainDelta = dLv - dPhys;
      const isOpposing =
        (dPhys > 0.6 && gainDelta < -0.45) ||
        (dPhys < -0.6 && gainDelta > 0.45) ||
        (Math.abs(dPhys) < 0.35 && Math.abs(dLv) > 1.8);
      if (isOpposing) opposeCnt++;
      const swayMag = isOpposing ? Math.abs(gainDelta) : Math.abs(gainDelta) * 0.25;
      swayVals.push(swayMag);
      if (swayMag > worstSway) {
        worstSway = swayMag;
        agcWorstTimeSec = tArr[k];
      }
    }
    if (stepCnt >= 4) agcOpposeRatio = opposeCnt / stepCnt;
    agcSwayP80Db = quantileSorted(swayVals.slice().sort((a, b) => a - b), 0.8);
  }

  return {
    seamStepP85Db: quantileSorted(seamSorted, 0.85),
    seamStepMedDb: quantileSorted(seamSorted, 0.5),
    seamStepCount,
    seamPairCount: validPairCount,
    seamWorstTimeSec,
    cvHandoffP75Db: quantileSorted(hoSorted, 0.75),
    cvHandoffMedDb: quantileSorted(hoSorted, 0.5),
    cvHandoffCrestP75: quantileSorted(crestSorted, 0.75),
    cvHandoffCount: hoSorted.length,
    cvHandoffRoughCount,
    cvHandoffWorstTimeSec,
    sonorantGateP85Db: quantileSorted(sonSorted, 0.85),
    sonorantGateMedDb: quantileSorted(sonSorted, 0.5),
    sonorantCliffCount,
    sonorantFrameCount: sonVals.length,
    sonorantWorstTimeSec,
    agcEffortSlopeDbPerSt,
    agcOpposeRatio,
    agcSwayP80Db,
    agcVoicedF0StdSemi,
    agcVoicedFrameCount: vIdx.length,
    agcWorstTimeSec,
  };
}

export function extractFeatures(samples, sampleRate, opts = {}) {
  const core = runCoreAnalysis(samples, sampleRate, opts);
  const {
    profile,
    n,
    durationSec,
    fftSize,
    hopSize,
    hopSec,
    peak,
    clipCount,
    maxSampleJump,
    dcOffset,
    dcToRmsRatio,
    exactFlatRatio,
    clippedPeakCycles,
    diffSqAll,
    maxRawDiff,
    maxRawDiffIdx,
    maxRms,
    activeIndices,
    maxAttackSlope,
    maxAttackTimeSec,
    tailDecaySec,
    tailStartSec,
    tailTruncatedAtEof,
    frameExtras,
    meanLogMag,
    specFrameCount,
  } = core;

  const frames = profile.frames;
  const activeCount = activeIndices.length;

  // --- v0.1 core scalars ---
  const meanHfRatio = activeCount
    ? activeIndices.reduce((s, idx) => s + frames[idx].hfRatio, 0) / activeCount
    : 0;

  const voicedFrames = activeIndices.map((i) => frames[i]).filter((f) => f.voiced);
  const voicedFrameCount = voicedFrames.length;
  const voicedRatio = activeCount ? voicedFrameCount / activeCount : 0;
  const voicedDurationSec = voicedFrameCount * hopSec;

  let shimmerSum = 0;
  let pairCount = 0;
  for (let i = 1; i < voicedFrames.length; i++) {
    const prev = voicedFrames[i - 1];
    const curr = voicedFrames[i];
    if (curr.timeSec - prev.timeSec <= 0.025) {
      shimmerSum += Math.abs(curr.rms - prev.rms) / Math.max(prev.rms, 1e-6);
      pairCount++;
    }
  }
  const f0Track = frames.map((f) => (f.voiced ? f.f0 : 0));
  const jitter = computeCycleJitter(core.norm, core.sampleRate, f0Track, hopSize);
  const shimmer = pairCount ? shimmerSum / pairCount : 0;

  const corrRmsHf = Math.abs(
    pearson(
      activeIndices.map((i) => frames[i].rms),
      activeIndices.map((i) => frames[i].hfRatio)
    )
  );
  const corrRmsCentroid = Math.abs(
    pearson(
      activeIndices.map((i) => frames[i].rms),
      activeIndices.map((i) => frames[i].spectralCentroidHz)
    )
  );
  const corrRmsF0 =
    voicedFrameCount >= 4
      ? Math.abs(
          pearson(
            voicedFrames.map((f) => f.rms),
            voicedFrames.map((f) => f.f0)
          )
        )
      : 0;
  const commonCauseCoupling = Math.max(corrRmsHf, corrRmsF0, corrRmsCentroid);

  // --- F9: Micro-clicks & short dropouts ---
  const rmsDiff = n > 1 ? Math.sqrt(diffSqAll / (n - 1)) : 0;
  const maxClickJump = peak > 1e-6 ? maxRawDiff / peak : 0;
  const clickRatio = rmsDiff > 1e-8 ? maxRawDiff / rmsDiff : 0;
  const clickTimeSec = n > 0 ? maxRawDiffIdx / core.sampleRate : 0;

  let dropoutCount = 0;
  let dropoutTimeSec = 0;
  if (activeCount >= 2 && n > 0) {
    const subLen = Math.max(16, Math.round(core.sampleRate * 0.005)); // 5ms blocks
    const firstSample = activeIndices[0] * hopSize;
    const lastSample = Math.min(n, activeIndices[activeCount - 1] * hopSize + hopSize);
    const numBlocks = Math.floor((lastSample - firstSample) / subLen);
    if (numBlocks >= 3) {
      const blockRms = new Float32Array(numBlocks);
      let maxBlockRms = 0;
      for (let b = 0; b < numBlocks; b++) {
        const s0 = firstSample + b * subLen;
        let sq = 0;
        for (let k = 0; k < subLen; k++) {
          const x = core.norm[s0 + k];
          sq += x * x;
        }
        const r = Math.sqrt(sq / subLen);
        blockRms[b] = r;
        if (r > maxBlockRms) maxBlockRms = r;
      }

      const maxGapBlocks = Math.max(1, Math.round(0.04 / 0.005)); // <= 40ms
      const dropFloor = maxBlockRms * 0.05;
      const wallThresh = maxBlockRms * 0.25;

      let b = 1;
      while (b < numBlocks - 1) {
        if (blockRms[b] < dropFloor && blockRms[b - 1] >= wallThresh) {
          let j = b;
          while (j < numBlocks - 1 && blockRms[j] < dropFloor) j++;
          const gapLen = j - b;
          if (gapLen >= 1 && gapLen <= maxGapBlocks && j < numBlocks && blockRms[j] >= wallThresh) {
            dropoutCount++;
            if (dropoutCount === 1) {
              dropoutTimeSec = (firstSample + b * subLen) / core.sampleRate;
            }
          }
          b = j;
        } else {
          b++;
        }
      }
    }
  }

  // --- F10: Crest factor & active RMS CV ---
  const activeRawRmsVals = activeIndices.map((i) => frameExtras[i].rawRms);
  const activeRmsVals = activeIndices.map((i) => frames[i].rms);
  const activeRawRms = activeRawRmsVals.length
    ? Math.sqrt(activeRawRmsVals.reduce((s, v) => s + v * v, 0) / activeRawRmsVals.length)
    : 0;
  const crestFactorDb =
    peak > 1e-6 && activeRawRms > 1e-6
      ? Math.max(0, Math.min(60, 20 * Math.log10(peak / activeRawRms)))
      : 0;
  const meanActiveRms = meanOf(activeRmsVals);
  const activeRmsCv = meanActiveRms > 1e-6 ? stdOf(activeRmsVals, meanActiveRms) / meanActiveRms : 0;

  // --- F11: Amplitude modulation DFT (2–16 Hz) ---
  let ampMod = { depth: 0, sinusoidality: 0, freqHz: 0 };
  if (activeCount >= 10 && meanActiveRms > 1e-6) {
    const firstAct = activeIndices[0];
    const lastAct = activeIndices[activeCount - 1];
    const envSeries = [];
    for (let i = firstAct; i <= lastAct; i++) {
      envSeries.push(frames[i].rms / meanActiveRms);
    }
    ampMod = computeModulationDft(envSeries, hopSec, 2, 16);
  }

  // --- F12–F21, F31–F35: Spectral aggregates over active frames ---
  const medianF0 = voicedFrameCount > 0 ? median(voicedFrames.map((f) => f.f0)) : 0;
  const activeCentroids = activeIndices.map((i) => frames[i].spectralCentroidHz);
  const spectralCentroidHz = activeCount ? meanOf(activeCentroids) : 0;
  const centroidStdHz = activeCount ? stdOf(activeCentroids, spectralCentroidHz) : 0;
  const bodyBand80_200Db = activeCount
    ? meanOf(activeIndices.map((i) => frameExtras[i].bodyBand80_200Db))
    : -90;
  const hf4500_7000Db = activeCount
    ? meanOf(activeIndices.map((i) => frameExtras[i].hf4500_7000Db))
    : -90;
  const activeHiBandDb = activeIndices.map((i) => frameExtras[i].hiBand2800_11000Db);
  const hiBand2800_11000StdDb = activeCount ? stdOf(activeHiBandDb, meanOf(activeHiBandDb)) : 0;

  // --- F36–F37: Coarticulation seam & mid-high band coupling from dbMatrix ---
  const dbMat = profile.spectrogram?.dbMatrix;
  let hiToMidStdDb = 0;
  let relMelFluxStdDb = 0;
  let midHiCorr = 1;
  if (Array.isArray(dbMat) && dbMat.length === frames.length && frames.length > 0 && dbMat[0].length >= 46) {
    const seamThr = Math.max(0.03, maxRms * 0.08);
    const hiToMidVals = [];
    const relFluxVals = [];
    const midBandVals = [];
    const hiBandVals = [];
    let currShape = new Float32Array(40);
    let prevShape = new Float32Array(40);
    let hasPrev = false;
    for (let i = 0; i < frames.length; i++) {
      if (frames[i].rms < seamThr) {
        hasPrev = false;
        continue;
      }
      const col = dbMat[i];
      let mu = 0;
      for (let m = 6; m <= 45; m++) mu += col[m];
      mu /= 40;
      for (let m = 6; m <= 45; m++) currShape[m - 6] = col[m] - mu;

      let hi = 0;
      let mid = 0;
      for (let m = 30; m <= 45; m++) hi += col[m];
      for (let m = 14; m <= 25; m++) mid += col[m];
      hiToMidVals.push(hi / 16 - mid / 12);

      let midC = 0;
      let hiC = 0;
      for (let m = 16; m <= 25; m++) midC += col[m];
      for (let m = 30; m <= 43; m++) hiC += col[m];
      midBandVals.push(midC / 10);
      hiBandVals.push(hiC / 14);

      if (hasPrev) {
        let d = 0;
        for (let k = 0; k < 40; k++) d += Math.abs(currShape[k] - prevShape[k]);
        relFluxVals.push(d / 40);
      }
      const tmp = prevShape;
      prevShape = currShape;
      currShape = tmp;
      hasPrev = true;
    }
    if (hiToMidVals.length >= 4) hiToMidStdDb = stdOf(hiToMidVals, meanOf(hiToMidVals));
    if (relFluxVals.length >= 4) relMelFluxStdDb = stdOf(relFluxVals, meanOf(relFluxVals));
    if (midBandVals.length >= 8) midHiCorr = pearson(midBandVals, hiBandVals);
  }

  // --- F38 & F40: Active-frame spectral kurtosis, frame crest, waveform skewness ---
  const specKurtMean = activeCount ? meanOf(activeIndices.map((i) => frameExtras[i].specKurtosis)) : 0;
  const frameCrestMean = activeCount ? meanOf(activeIndices.map((i) => frameExtras[i].frameCrest)) : 0;
  const waveSkewMean = activeCount ? meanOf(activeIndices.map((i) => frameExtras[i].frameSkew)) : 0;

  // --- F39: Syllable peak cadence elasticity ---
  const syllPeakTimes = [];
  const syllPeakThr = maxRms * 0.25;
  for (let i = 2; i + 2 < frames.length; i++) {
    const r = frames[i].rms;
    if (
      r >= syllPeakThr &&
      r > frames[i - 1].rms &&
      r >= frames[i + 1].rms &&
      r > frames[i - 2].rms &&
      r >= frames[i + 2].rms
    ) {
      const t = frames[i].timeSec;
      if (syllPeakTimes.length === 0 || t - syllPeakTimes[syllPeakTimes.length - 1] >= 0.08) {
        syllPeakTimes.push(t);
      }
    }
  }
  const syllPeakCount = syllPeakTimes.length;
  const syllIois = [];
  for (let i = 1; i < syllPeakCount; i++) syllIois.push(syllPeakTimes[i] - syllPeakTimes[i - 1]);
  const meanSyllIoi = meanOf(syllIois);
  const syllIoiCv = syllIois.length >= 2 && meanSyllIoi > 1e-4 ? stdOf(syllIois, meanSyllIoi) / meanSyllIoi : 0;

  // --- F41–F48 (v0.10): Prosodic & Articulatory Dynamics (zero extra FFT) ---
  const syllPeakAmps = [];
  const syllOnsetRises = [];
  for (let i = 2; i + 2 < frames.length; i++) {
    const r = frames[i].rms;
    if (
      r >= maxRms * 0.18 &&
      r > frames[i - 1].rms &&
      r >= frames[i + 1].rms &&
      r > frames[i - 2].rms &&
      r >= frames[i + 2].rms
    ) {
      syllPeakAmps.push(r);
      syllOnsetRises.push(Math.max(0, r - frames[i - 2].rms));
    }
  }
  const meanSyllAmp = meanOf(syllPeakAmps);
  const syllPeakAmpCv =
    syllPeakAmps.length >= 3 && meanSyllAmp > 1e-6 ? stdOf(syllPeakAmps, meanSyllAmp) / meanSyllAmp : 1;
  const meanOnsetRise = meanOf(syllOnsetRises);
  const onsetAttackCv =
    syllOnsetRises.length >= 3 && meanOnsetRise > 1e-6
      ? stdOf(syllOnsetRises, meanOnsetRise) / meanOnsetRise
      : 1;

  // F41 & F46: Pitch declination slope & 90th-percentile curvature
  const dynVoicedSemi = [];
  const voicedHnrVals = [];
  const dynThr = Math.max(0.03, maxRms * 0.1);
  for (let i = 0; i < frames.length; i++) {
    if (frames[i].rms >= dynThr && frames[i].voiced && frames[i].f0 > 50) {
      dynVoicedSemi.push(12 * Math.log2(frames[i].f0 / 100));
      voicedHnrVals.push(frames[i].hnrDb);
    }
  }
  let f0SlopeSemi = 0;
  let f0CurvP90Semi = 0;
  if (dynVoicedSemi.length >= 10) {
    const xs = new Float64Array(dynVoicedSemi.length);
    const invLen = 1 / dynVoicedSemi.length;
    for (let i = 0; i < dynVoicedSemi.length; i++) xs[i] = i * invLen;
    f0SlopeSemi = pearson(xs, dynVoicedSemi) * stdOf(dynVoicedSemi, meanOf(dynVoicedSemi));
    const curvVals = [];
    for (let i = 1; i + 1 < dynVoicedSemi.length; i++) {
      const d2 = Math.abs(dynVoicedSemi[i + 1] - 2 * dynVoicedSemi[i] + dynVoicedSemi[i - 1]);
      if (d2 < 6) curvVals.push(d2);
    }
    if (curvVals.length >= 4) f0CurvP90Semi = percentile(curvVals, 0.9);
  }
  const hnrStdDb = voicedHnrVals.length >= 4 ? stdOf(voicedHnrVals, meanOf(voicedHnrVals)) : 0;

  // F43: Internal unvoiced consonant release ratio inside active span
  let internalUnvoicedRatio = 0;
  if (activeCount >= 4) {
    const firstActIdx = activeIndices[0];
    const lastActIdx = activeIndices[activeCount - 1];
    const spanLen = Math.max(1, lastActIdx - firstActIdx + 1);
    let unvCnt = 0;
    for (let i = firstActIdx; i <= lastActIdx; i++) {
      if (frames[i].rms >= maxRms * 0.1 && !frames[i].voiced) unvCnt++;
    }
    internalUnvoicedRatio = unvCnt / spanLen;
  }

  // F45: MFCC 1–8 frame-to-frame articulatory velocity from dbMatrix (precomputed DCT cosines, zero per-frame alloc)
  let mfccVelMean = 0;
  if (Array.isArray(dbMat) && dbMat.length === frames.length && frames.length > 0 && dbMat[0].length >= 48) {
    const M = dbMat[0].length;
    const invM = 1 / M;
    const dctCos = new Float64Array(8 * M);
    for (let k = 0; k < 8; k++) {
      const factor = (Math.PI * (k + 1)) / M;
      for (let m = 0; m < M; m++) dctCos[k * M + m] = Math.cos(factor * (m + 0.5));
    }
    let prevC = new Float64Array(8);
    let currC = new Float64Array(8);
    let hasPrevC = false;
    let velSum = 0;
    let velCnt = 0;
    for (let i = 0; i < frames.length; i++) {
      if (frames[i].rms < dynThr) {
        hasPrevC = false;
        continue;
      }
      const col = dbMat[i];
      for (let k = 0; k < 8; k++) {
        let s = 0;
        const baseOff = k * M;
        for (let m = 0; m < M; m++) s += col[m] * dctCos[baseOff + m];
        currC[k] = s * invM;
      }
      if (hasPrevC) {
        let ds = 0;
        for (let k = 0; k < 8; k++) {
          const d = currC[k] - prevC[k];
          ds += d * d;
        }
        velSum += Math.sqrt(ds);
        velCnt++;
      }
      const tmp = prevC;
      prevC = currC;
      currC = tmp;
      hasPrevC = true;
    }
    if (velCnt > 0) mfccVelMean = velSum / velCnt;
  }

  // F47: Internal pause duration CV
  let pauseDurCv = 1;
  if (frames.length >= 10) {
    const pauseLens = [];
    let inGap = false;
    let gapStart = 0;
    let seenAct = false;
    for (let i = 0; i < frames.length; i++) {
      const act = frames[i].rms >= 0.03;
      if (act) {
        if (inGap && seenAct) {
          const dur = (i - gapStart) * hopSec;
          if (dur >= 0.06) pauseLens.push(dur);
        }
        seenAct = true;
        inGap = false;
      } else if (seenAct && !inGap) {
        inGap = true;
        gapStart = i;
      }
    }
    if (pauseLens.length >= 3) {
      const mp = meanOf(pauseLens);
      if (mp > 1e-4) pauseDurCv = stdOf(pauseLens, mp) / mp;
    }
  }

  // --- F49–F64 (v0.10): Acoustics, Codec, Micro-Expression & Listener Fatigue (zero extra FFT) ---
  // F49: Late room reverb tail ratio (sustained low-level -35..-18 dB decay frames relative to active span)
  let lateReverbRatio = 0;
  if (activeCount >= 10 && maxRms > 1e-5) {
    const revLo = maxRms * 0.018;
    const revHi = maxRms * 0.125;
    let tailCnt = 0;
    for (let i = 1; i < frames.length; i++) {
      const r = frames[i].rms;
      if (r >= revLo && r <= revHi && frames[i - 1].rms >= r) tailCnt++;
    }
    lateReverbRatio = tailCnt / Math.max(1, frames.length);
  }

  // F50: Pre-echo smear before sharp onset jumps
  let preEchoRatio = 0;
  if (frames.length >= 8 && maxRms > 1e-5) {
    const preVals = [];
    for (let i = 4; i < frames.length; i++) {
      const jump = frames[i].rms - frames[i - 1].rms;
      if (jump >= maxRms * 0.28 && frames[i - 3].rms < maxRms * 0.06) {
        preVals.push(frames[i - 1].rms / Math.max(frames[i].rms, 1e-6));
      }
    }
    if (preVals.length >= 2) preEchoRatio = meanOf(preVals);
  }

  // F51: Deepest spectral band hole in mean active Mel spectrum (bands 10..34)
  // F52: Mid-band flux jitter (rapid 500-2500 Hz micro-beating)
  // F58: Upper formant MFCC 5-8 temporal std
  let spectralHoleDepthDb = 0;
  let midBandFluxJitter = 0;
  let upperMfccStd = 0;
  if (Array.isArray(dbMat) && dbMat.length === frames.length && frames.length > 0 && dbMat[0].length >= 48) {
    const M = dbMat[0].length;
    const meanMel = new Float64Array(M);
    let actMelCnt = 0;
    const midDeltas = [];
    let prevMid = 0;
    let hasPrevMid = false;

    const invM = 1 / M;
    const dctHi = new Float64Array(4 * M);
    for (let k = 0; k < 4; k++) {
      const factor = (Math.PI * (k + 5)) / M;
      for (let m = 0; m < M; m++) dctHi[k * M + m] = Math.cos(factor * (m + 0.5));
    }
    const hiSums = new Float64Array(4);
    const hiSqSums = new Float64Array(4);

    for (let i = 0; i < frames.length; i++) {
      if (frames[i].rms < dynThr) {
        hasPrevMid = false;
        continue;
      }
      const col = dbMat[i];
      for (let m = 0; m < M; m++) meanMel[m] += col[m];
      actMelCnt++;

      let midMean = 0;
      for (let m = 14; m <= 27; m++) midMean += col[m];
      midMean /= 14;
      if (hasPrevMid) midDeltas.push(Math.abs(midMean - prevMid));
      prevMid = midMean;
      hasPrevMid = true;

      for (let k = 0; k < 4; k++) {
        let s = 0;
        const off = k * M;
        for (let m = 0; m < M; m++) s += col[m] * dctHi[off + m];
        const v = s * invM;
        hiSums[k] += v;
        hiSqSums[k] += v * v;
      }
    }

    if (actMelCnt >= 5) {
      for (let m = 0; m < M; m++) meanMel[m] /= actMelCnt;
      for (let m = 10; m <= 34; m++) {
        const neigh = 0.5 * (meanMel[m - 2] + meanMel[m + 2]);
        const dip = neigh - meanMel[m];
        if (dip > spectralHoleDepthDb) spectralHoleDepthDb = dip;
      }
      let hiStdSum = 0;
      for (let k = 0; k < 4; k++) {
        const mu = hiSums[k] / actMelCnt;
        hiStdSum += Math.sqrt(Math.max(0, hiSqSums[k] / actMelCnt - mu * mu));
      }
      upperMfccStd = hiStdSum / 4;
    }
    if (midDeltas.length >= 6) {
      const mm = meanOf(midDeltas);
      midBandFluxJitter = stdOf(midDeltas, mm);
    }
  }

  // F53, F55, F56, F59: Active-frame aggregates
  const effectiveCutoffHz = activeCount
    ? percentile(
        activeIndices.map((i) => frameExtras[i].rolloff99Hz),
        0.9
      )
    : 0;
  const voicedCoreFlatness = voicedFrameCount
    ? meanOf(
        frames
          .map((fr, idx) => (fr.voiced ? frameExtras[idx].voicedCoreFlatness : -1))
          .filter((v) => v >= 0)
      )
    : 0;
  const waveKurtMean = activeCount ? meanOf(activeIndices.map((i) => frameExtras[i].frameKurt)) : 0;
  // F65: High-frequency auditory-filter phase graininess (Patterson 1987 / Kohlrausch 1995)
  // Measures median time-domain waveform kurtosis inside 1.2–4.5 kHz bandpass (2400 Hz, Q=0.8)
  // specifically on voiced, non-sibilant vowel-core frames (f0 >= 155 Hz, hfRatio < 0.35) so
  // low-F0 male glottal-period gaps (~8ms) and voiceless plosive/sibilant bursts do not false-trigger.
  let hfBandWaveKurt = 3.0;
  let hfBandWaveKurtCount = 0;
  const f65Win = Math.max(128, Math.round(sampleRate * 0.021)); // ~21 ms regardless of sampleRate (504 @ 24 kHz)
  if (n >= f65Win && sampleRate >= 8000 && maxRms > 1e-4 && frames.length > 0) {
    const fc = 2400;
    const Q = 0.8;
    const w0 = (2 * Math.PI * fc) / sampleRate;
    const alpha = Math.sin(w0) / (2 * Q);
    const a0 = 1 + alpha;
    const b0 = alpha / a0;
    const b2 = -alpha / a0;
    const a1 = (-2 * Math.cos(w0)) / a0;
    const a2 = (1 - alpha) / a0;
    const bp = new Float32Array(n);
    let bx1 = 0, bx2 = 0, by1 = 0, by2 = 0;
    for (let i = 0; i < n; i++) {
      const xi = samples[i];
      const yi = b0 * xi + b2 * bx2 - a1 * by1 - a2 * by2;
      bp[i] = yi;
      bx2 = bx1; bx1 = xi; by2 = by1; by1 = yi;
    }
    const win = f65Win;
    const step = Math.max(64, Math.round(win * 0.5));
    const hfRmsThr = Math.max(0.012, maxRms * 0.04);
    const kVals = [];
    for (let s = 0; s + win <= n; s += step) {
      const centerSec = (s + win * 0.5) / sampleRate;
      const fi = Math.min(frames.length - 1, Math.max(0, Math.round(centerSec / hopSec)));
      const fr = frames[fi];
      if (!fr || !fr.voiced || fr.f0 < 155 || fr.hfRatio >= 0.35) continue;
      let e = 0;
      for (let i = 0; i < win; i++) {
        const v = bp[s + i];
        e += v * v;
      }
      const r = Math.sqrt(e / win);
      if (r < hfRmsThr) continue;
      const invR = 1 / r;
      let m4 = 0;
      for (let i = 0; i < win; i++) {
        const z = bp[s + i] * invR;
        const z2 = z * z;
        m4 += z2 * z2;
      }
      kVals.push(m4 / win);
    }
    hfBandWaveKurtCount = kVals.length;
    if (kVals.length >= 4) {
      kVals.sort((a, b) => a - b);
      hfBandWaveKurt = kVals[Math.floor(kVals.length / 2)];
    }
  }
  const proximityBoomRatio = activeCount
    ? meanOf(activeIndices.map((i) => frameExtras[i].proximityBoomRatio))
    : 0;

  // F54: Compressor / AGC noise-floor pumping (floor level surging during gaps)
  let noiseFloorPumping = 0;
  if (frames.length >= 20 && maxRms > 1e-5) {
    const gapFloors = [];
    let inGap = false;
    let gapMin = Infinity;
    let seenAct = false;
    for (let i = 0; i < frames.length; i++) {
      const r = frames[i].rms;
      if (r >= 0.04) {
        if (inGap && seenAct && Number.isFinite(gapMin)) gapFloors.push(gapMin);
        seenAct = true;
        inGap = false;
        gapMin = Infinity;
      } else if (seenAct) {
        inGap = true;
        if (r < gapMin) gapMin = r;
      }
    }
    if (gapFloors.length >= 2) {
      const gfMean = meanOf(gapFloors);
      const gfStd = stdOf(gapFloors, gfMean);
      const floorRel = gfMean / Math.max(maxRms, 1e-5);
      // Only flag audible elevated noise floors (>= 4% of peak) surging during pauses
      noiseFloorPumping =
        floorRel >= 0.04 ? Math.min(1, floorRel * 8 + (gfStd / Math.max(gfMean, 1e-5)) * 0.35) : 0;
    }
  }

  // F57: Tail decay monotony across multiple phrase ends
  const phraseTailDurs = [];
  if (frames.length >= 15) {
    let inAct = false;
    let peakIdx = 0;
    let peakVal = 0;
    for (let i = 0; i < frames.length; i++) {
      const r = frames[i].rms;
      if (r >= 0.03) {
        if (!inAct) {
          inAct = true;
          peakIdx = i;
          peakVal = r;
        } else if (r >= peakVal * 0.7) {
          peakIdx = i;
          if (r > peakVal) peakVal = r;
        }
      } else if (inAct) {
        phraseTailDurs.push(Math.max(hopSec, (i - peakIdx) * hopSec));
        inAct = false;
      }
    }
    if (inAct) phraseTailDurs.push(Math.max(hopSec, (frames.length - peakIdx) * hopSec));
  }
  const phraseEndCount = phraseTailDurs.length;
  const meanTailDur = meanOf(phraseTailDurs);
  const tailDecayCv =
    phraseEndCount >= 3 && meanTailDur > 1e-4 ? stdOf(phraseTailDurs, meanTailDur) / meanTailDur : 1;

  // F60: Longest continuous high-sibilance run
  let maxSibilantRunSec = 0;
  {
    let curRun = 0;
    for (let i = 0; i < frames.length; i++) {
      if (frames[i].rms >= dynThr && frameExtras[i].sibilanceRatio >= 0.35) {
        curRun++;
        if (curRun * hopSec > maxSibilantRunSec) maxSibilantRunSec = curRun * hopSec;
      } else {
        curRun = 0;
      }
    }
  }

  // F61: Creaky vocal fry drag ratio (voiced frames < 115 Hz) & F62: Max sustained intra-run F0 register break jump
  let vocalFryRatio = 0;
  let maxIntraRunF0JumpSemi = 0;
  if (voicedFrameCount >= 5) {
    let fryCnt = 0;
    for (let i = 0; i < frames.length; i++) {
      if (frames[i].voiced && frames[i].f0 > 50 && frames[i].f0 < 115) fryCnt++;
    }
    vocalFryRatio = fryCnt / voicedFrameCount;

    // Require 2 stable pre-frames and 2 stable post-frames to ignore 1-frame pitch-tracker octave glitches
    for (let i = 2; i + 1 < frames.length; i++) {
      const a0 = frames[i - 2];
      const a1 = frames[i - 1];
      const b0 = frames[i];
      const b1 = frames[i + 1];
      if (
        a0.voiced &&
        a1.voiced &&
        b0.voiced &&
        b1.voiced &&
        a0.f0 > 50 &&
        a1.f0 > 50 &&
        b0.f0 > 50 &&
        b1.f0 > 50
      ) {
        const preStable = Math.abs(12 * Math.log2(a1.f0 / a0.f0)) < 1.5;
        const postStable = Math.abs(12 * Math.log2(b1.f0 / b0.f0)) < 1.5;
        if (preStable && postStable) {
          const jump = Math.abs(12 * Math.log2(b0.f0 / a1.f0));
          if (jump > maxIntraRunF0JumpSemi) maxIntraRunF0JumpSemi = jump;
        }
      }
    }
  }

  // F63: Stress micro-tremor depth (8–13 Hz amplitude modulation in active span)
  let stressTremorDepth = 0;
  if (activeCount >= 25 && meanActiveRms > 1e-6) {
    const firstAct = activeIndices[0];
    const lastAct = activeIndices[activeCount - 1];
    const envSpan = [];
    for (let i = firstAct; i <= lastAct; i++) envSpan.push(frames[i].rms / meanActiveRms);
    const trem = computeModulationDft(envSpan, hopSec, 8, 13);
    stressTremorDepth = trem.depth * trem.sinusoidality;
  }

  // F64: Ear-canal resonance fatigue density (mean harshnessRatio 2.5-5.5 kHz weighted by active duty)
  const meanHarshBand = activeCount ? meanOf(activeIndices.map((i) => frames[i].harshnessRatio)) : 0;
  const earFatigueDensity = meanHarshBand * (activeCount / Math.max(1, frames.length));

  const lowBandRatio = activeCount ? meanOf(activeIndices.map((i) => frameExtras[i].lowBandRatio)) : 0;
  const subBassRatio = activeCount ? meanOf(activeIndices.map((i) => frameExtras[i].subBassRatio)) : 0;
  const meanRoughness = activeCount ? meanOf(activeIndices.map((i) => frameExtras[i].roughness)) : 0;

  const piercingProms = activeIndices.map((i) => frameExtras[i].piercingPromDb);
  const piercingShares = activeIndices.map((i) => frameExtras[i].piercingShare);
  const piercingProminenceDb = activeCount ? meanOf(piercingProms) : 0;
  const piercingBandShare = activeCount ? meanOf(piercingShares) : 0;
  let piercingHits = 0;
  const piercingHitFreqs = [];
  for (const idx of activeIndices) {
    if (frameExtras[idx].piercingPromDb >= 14 && frameExtras[idx].piercingShare >= 0.12) {
      piercingHits++;
      piercingHitFreqs.push(frameExtras[idx].piercingHz);
    }
  }
  const piercingPersistence = activeCount ? piercingHits / activeCount : 0;
  const piercingFreqHz = piercingHitFreqs.length
    ? median(piercingHitFreqs)
    : activeCount
      ? median(activeIndices.map((i) => frameExtras[i].piercingHz))
      : 0;

  const sibRatios = activeIndices.map((i) => frameExtras[i].sibilanceRatio);
  const meanSibilanceRatio = activeCount ? meanOf(sibRatios) : 0;
  const p90SibilanceRatio = activeCount ? percentile(sibRatios, 0.9) : 0;

  // F17: Real cepstrum comb detector
  const comb =
    specFrameCount > 0
      ? computeCepstrumComb(meanLogMag, core.sampleRate, fftSize, medianF0)
      : { nonPitchCepstralPeak: 0, combNotchDepthDb: 0, combDelayMs: 0 };

  const boxyRatio = activeCount ? meanOf(activeIndices.map((i) => frameExtras[i].boxyRatio)) : 0;
  const presenceRatio = activeCount ? meanOf(activeIndices.map((i) => frameExtras[i].presenceRatio)) : 0;
  const midOnlyRatio = activeCount ? meanOf(activeIndices.map((i) => frameExtras[i].midOnlyRatio)) : 0;
  const lowWarmthRatio = activeCount ? meanOf(activeIndices.map((i) => frameExtras[i].lowWarmthRatio)) : 0;
  const highAirRatio = activeCount ? meanOf(activeIndices.map((i) => frameExtras[i].highAirRatio)) : 0;
  const meanTop1PeakShare = activeCount ? meanOf(activeIndices.map((i) => frameExtras[i].top1Share)) : 0;
  const meanVoicedHnrDb = voicedFrameCount ? meanOf(voicedFrames.map((f) => f.hnrDb)) : 0;
  const meanSpectralFlatness = activeCount
    ? meanOf(activeIndices.map((i) => frames[i].spectralFlatness))
    : 0;
  const lowToMidTiltDb = activeCount ? meanOf(activeIndices.map((i) => frameExtras[i].lowToMidTiltDb)) : 0;
  const midHighFlatness = activeCount ? meanOf(activeIndices.map((i) => frameExtras[i].midHighFlatness)) : 0;

  // F32: Mean spectral flux across consecutive active frames
  let fluxSum = 0;
  let fluxCount = 0;
  for (let k = 1; k < activeCount; k++) {
    if (activeIndices[k] === activeIndices[k - 1] + 1) {
      fluxSum += frames[activeIndices[k]].spectralFlux;
      fluxCount++;
    }
  }
  const meanSpectralFlux = fluxCount > 0 ? fluxSum / fluxCount : 0;

  // --- F22–F25: Pitch contour statistics ---
  const voicedSemi = voicedFrames.map((f) => 12 * Math.log2(Math.max(f.f0, 1) / 100));
  const f0RangeSemitones =
    voicedSemi.length >= 4 ? percentile(voicedSemi, 0.95) - percentile(voicedSemi, 0.05) : 0;

  let diff1Sum = 0;
  let diff1Count = 0;
  let diff2Sum = 0;
  let diff2Count = 0;
  let flatSteps = 0;
  let snapJumpCount = 0;

  // Build contiguous voiced runs (in semitones) for F0 modulation DFT & autotune detection
  const voicedRuns = [];
  let currentRun = [];
  for (let i = 0; i < voicedFrames.length; i++) {
    if (i === 0 || voicedFrames[i].timeSec - voicedFrames[i - 1].timeSec <= 0.025) {
      currentRun.push(voicedSemi[i]);
    } else {
      if (currentRun.length) voicedRuns.push(currentRun);
      currentRun = [voicedSemi[i]];
    }
  }
  if (currentRun.length) voicedRuns.push(currentRun);

  let longestRun = [];
  for (const run of voicedRuns) {
    if (run.length > longestRun.length) longestRun = run;
    for (let i = 1; i < run.length; i++) {
      const d1 = Math.abs(run[i] - run[i - 1]);
      diff1Sum += d1;
      diff1Count++;
      if (d1 < 0.04) flatSteps++;
    }
    for (let i = 1; i + 1 < run.length; i++) {
      diff2Sum += Math.abs(run[i + 1] - 2 * run[i] + run[i - 1]);
      diff2Count++;
    }
    // Snap jumps: >= 0.7 semitones in 1-2 frames flanked by flat steps
    for (let i = 1; i + 1 < run.length; i++) {
      const prevFlat = i >= 2 ? Math.abs(run[i - 1] - run[i - 2]) < 0.12 : true;
      const jump1 = Math.abs(run[i] - run[i - 1]);
      const nextFlat1 = Math.abs(run[i + 1] - run[i]) < 0.12;
      if (prevFlat && jump1 >= 0.7 && nextFlat1) {
        snapJumpCount++;
      } else if (i + 2 < run.length) {
        const jump2 = Math.abs(run[i + 1] - run[i - 1]);
        const nextFlat2 = Math.abs(run[i + 2] - run[i + 1]) < 0.12;
        if (prevFlat && jump1 < 0.7 && jump2 >= 0.7 && nextFlat2) {
          snapJumpCount++;
          i++;
        }
      }
    }
  }

  const f0MeanAbsDiffSemi = diff1Count > 0 ? diff1Sum / diff1Count : 0;
  const f0SecondDiffSemi = diff2Count > 0 ? diff2Sum / diff2Count : 0;
  const flatStepRatio = diff1Count > 0 ? flatSteps / diff1Count : 0;

  const f0Mod =
    longestRun.length >= 10
      ? computeModulationDft(longestRun, hopSec, 3, 12)
      : { depth: 0, sinusoidality: 0, freqHz: 0 };

  // --- F26: Internal rebound shock ---
  let maxInternalShock = 0;
  let internalShockTimeSec = 0;
  if (activeCount >= 6) {
    const startK = Math.floor(activeCount * 0.2);
    let localPeakRms = 0;
    for (let k = 0; k < startK; k++) {
      const r = frames[activeIndices[k]].rms;
      if (r > localPeakRms) localPeakRms = r;
    }

    let inValley = false;
    let valleyMinRms = Infinity;
    for (let idx = activeIndices[startK]; idx <= activeIndices[activeCount - 1]; idx++) {
      const f = frames[idx];
      if (!inValley) {
        if (f.rms > localPeakRms) localPeakRms = f.rms;
        if (localPeakRms > 0 && f.rms <= localPeakRms * 0.65) {
          inValley = true;
          valleyMinRms = f.rms;
        }
      } else {
        if (f.rms < valleyMinRms) {
          valleyMinRms = f.rms;
        } else if (f.rms >= valleyMinRms * 1.25 || f.rms >= localPeakRms * 0.75) {
          const shock = f.envelopeCurvature * (0.5 + f.hfRatio);
          if (shock > maxInternalShock) {
            maxInternalShock = shock;
            internalShockTimeSec = f.timeSec;
          }
          if (f.rms >= localPeakRms * 0.85) {
            inValley = false;
            localPeakRms = f.rms;
          }
        }
      }
    }
  }

  // --- F27: Onset cadence / metronomic IOI ---
  const onsets = profile.markers.onsets;
  const onsetCount = onsets.length;
  const iois = [];
  for (let i = 1; i < onsets.length; i++) {
    iois.push(onsets[i] - onsets[i - 1]);
  }
  const meanIoiSec = meanOf(iois);
  const ioiCv = iois.length >= 3 && meanIoiSec > 1e-6 ? stdOf(iois, meanIoiSec) / meanIoiSec : 0;

  // --- F28: Mains hum drone (50/100/150 vs 60/120/180 Hz across all frames) ---
  const mains = analyzeMainsHum(core.samples, core.sampleRate);

  // --- F29: Bitcrush & aliasing ---
  let uniqueLevelRatio = 0;
  if (peak > 1e-5 && activeCount > 0) {
    const seen = new Uint8Array(1025);
    let distinct = 0;
    const invP = 1 / peak;
    for (const idx of activeIndices) {
      const startSample = idx * hopSize;
      const endSample = Math.min(n, startSample + hopSize);
      for (let i = startSample; i < endSample; i++) {
        const s = Number.isFinite(core.samples[i]) ? core.samples[i] : 0;
        const q = Math.max(0, Math.min(1024, Math.round(s * invP * 512) + 512));
        if (seen[q] === 0) {
          seen[q] = 1;
          distinct++;
        }
      }
    }
    uniqueLevelRatio = distinct / 1025;
  }
  const aliasingFloorRatio = activeCount
    ? meanOf(activeIndices.map((i) => frameExtras[i].aliasingFloorRatio))
    : 0;

  // --- F30: Stereo phase discomfort ---
  const channels = opts?.channels;
  const numChannels = Array.isArray(channels) && channels.length >= 1 ? channels.length : 1;
  let stereoCorr = 1;
  let lrImbalance = 0;
  if (numChannels >= 2 && channels[0] && channels[1]) {
    const chL = channels[0];
    const chR = channels[1];
    const len = Math.min(chL.length, chR.length);
    if (len >= 3) {
      stereoCorr = pearson(chL, chR);
      let sqL = 0;
      let sqR = 0;
      for (let i = 0; i < len; i++) {
        const l = Number.isFinite(chL[i]) ? chL[i] : 0;
        const r = Number.isFinite(chR[i]) ? chR[i] : 0;
        sqL += l * l;
        sqR += r * r;
      }
      const rmsL = Math.sqrt(sqL / len);
      const rmsR = Math.sqrt(sqR / len);
      const sumLR = rmsL + rmsR;
      lrImbalance = sumLR > 1e-9 ? Math.abs(rmsL - rmsR) / sumLR : 0;
    }
  }

  // --- v0.5 Neuroscience DSP lenses: MPS roughness (30-150Hz vs 4-16Hz) & subharmonics ---
  const mps = computeMpsRoughness(core.samples, core.sampleRate);
  const subharmonicRatio = computeSubharmonicRatio(core.norm, core.sampleRate, f0Track, hopSize);

  // --- v0.6 Breath & Pause Profile ---
  const breath = computeBreathPauseProfile(frames, durationSec);

  // --- F66–F70 measurement axes (rise, burst-vs-vowel, nasal spike, resonance bands) ---
  const phrase = computePhraseMeasures(core.norm, core.sampleRate, frames, frameExtras, maxRms);

  // --- F71–F77 distributional legato, LPC formant, mora elasticity & breath mirrors ---
  const legato = computeLegatoMeasures(frames, frameExtras, dbMat, maxRms, core.norm, core.sampleRate);
  const nextMirrors = computeNextGenKawaiiMirrors(core.norm, core.sampleRate, frames, frameExtras, dbMat, maxRms);

  // --- v0.12 Pure-JS Mathematical Lenses (non-veto) ---
  const bico = computeBicoherence(core.norm, core.sampleRate, frames, hopSec);
  const scat = computeScatteringTexture(dbMat, frames, hopSec);
  const f0PermEntropy = computePermutationEntropy(voicedFrames.map((f) => f.f0));
  const rmsPermEntropy = computePermutationEntropy(activeRmsVals);

  const featuresObj = {
    // === 16 v0.1 backward-compatible scalar keys ===
    sampleRate: core.sampleRate,
    durationSec: roundTo(durationSec, 3),
    frameCount: frames.length,
    activeFrameCount: activeCount,
    peak: roundTo(peak, 4),
    clipRatio: roundTo(clipCount / Math.max(n, 1), 5),
    maxSampleJump: roundTo(maxSampleJump, 4),
    maxAttackSlope: roundTo(maxAttackSlope, 4),
    maxAttackTimeSec: roundTo(maxAttackTimeSec, 3),
    meanHfRatio: roundTo(meanHfRatio, 4),
    voicedRatio: roundTo(voicedRatio, 4),
    jitter: roundTo(jitter, 5),
    shimmer: roundTo(shimmer, 5),
    commonCauseCoupling: roundTo(commonCauseCoupling, 4),
    tailDecaySec: roundTo(tailDecaySec, 3),
    tailStartSec: roundTo(tailStartSec, 3),

    // === F7–F11: Waveform & dynamics ===
    exactFlatRatio: roundTo(exactFlatRatio, 5),
    clippedPeakCycles: Math.round(finite(clippedPeakCycles, 0)),
    dcOffset: roundTo(dcOffset, 5),
    dcToRmsRatio: roundTo(dcToRmsRatio, 4),
    clickRatio: roundTo(clickRatio, 3),
    maxClickJump: roundTo(maxClickJump, 4),
    clickTimeSec: roundTo(clickTimeSec, 3),
    dropoutCount: Math.round(finite(dropoutCount, 0)),
    dropoutTimeSec: roundTo(dropoutTimeSec, 3),
    crestFactorDb: roundTo(crestFactorDb, 3),
    activeRmsCv: roundTo(activeRmsCv, 4),
    ampModDepth: roundTo(ampMod.depth, 4),
    ampModSinusoidality: roundTo(ampMod.sinusoidality, 4),
    ampModFreqHz: roundTo(ampMod.freqHz, 3),

    // === F12–F20: Spectral aggression & hollowness ===
    medianF0: roundTo(medianF0, 2),
    spectralCentroidHz: roundTo(spectralCentroidHz, 2),
    lowBandRatio: roundTo(lowBandRatio, 4),
    subBassRatio: roundTo(subBassRatio, 4),
    meanRoughness: roundTo(meanRoughness, 4),
    piercingProminenceDb: roundTo(piercingProminenceDb, 2),
    piercingBandShare: roundTo(piercingBandShare, 4),
    piercingPersistence: roundTo(piercingPersistence, 4),
    piercingFreqHz: roundTo(piercingFreqHz, 1),
    meanSibilanceRatio: roundTo(meanSibilanceRatio, 4),
    p90SibilanceRatio: roundTo(p90SibilanceRatio, 4),
    nonPitchCepstralPeak: roundTo(comb.nonPitchCepstralPeak, 4),
    combNotchDepthDb: roundTo(comb.combNotchDepthDb, 2),
    combDelayMs: roundTo(comb.combDelayMs, 3),
    boxyRatio: roundTo(boxyRatio, 4),
    presenceRatio: roundTo(presenceRatio, 4),
    midOnlyRatio: roundTo(midOnlyRatio, 4),
    lowWarmthRatio: roundTo(lowWarmthRatio, 4),
    highAirRatio: roundTo(highAirRatio, 4),
    meanTop1PeakShare: roundTo(meanTop1PeakShare, 4),

    // === F21–F27: Presence, prosody, control, artifice, cadence ===
    meanVoicedHnrDb: roundTo(meanVoicedHnrDb, 2),
    meanSpectralFlatness: roundTo(meanSpectralFlatness, 4),
    voicedDurationSec: roundTo(voicedDurationSec, 3),
    voicedFrameCount: Math.round(finite(voicedFrameCount, 0)),
    f0RangeSemitones: roundTo(f0RangeSemitones, 3),
    f0MeanAbsDiffSemi: roundTo(f0MeanAbsDiffSemi, 4),
    f0SecondDiffSemi: roundTo(f0SecondDiffSemi, 4),
    f0ModDepthSemi: roundTo(f0Mod.depth, 4),
    f0ModSinusoidality: roundTo(f0Mod.sinusoidality, 4),
    f0ModFreqHz: roundTo(f0Mod.freqHz, 3),
    flatStepRatio: roundTo(flatStepRatio, 4),
    snapJumpCount: Math.round(finite(snapJumpCount, 0)),
    maxInternalShock: roundTo(maxInternalShock, 4),
    internalShockTimeSec: roundTo(internalShockTimeSec, 3),
    onsetCount: Math.round(finite(onsetCount, 0)),
    ioiCv: roundTo(ioiCv, 4),
    meanIoiSec: roundTo(meanIoiSec, 3),

    // === F28–F30: Environment, digital, spatial ===
    mainsHumRatio: roundTo(mains.mainsHumRatio, 4),
    mainsPersistence: roundTo(mains.mainsPersistence, 4),
    mainsFreqHz: roundTo(mains.mainsFreqHz, 1),
    uniqueLevelRatio: roundTo(uniqueLevelRatio, 4),
    aliasingFloorRatio: roundTo(aliasingFloorRatio, 4),
    numChannels: Math.round(finite(numChannels, 1)),
    stereoCorr: roundTo(stereoCorr, 4),
    lrImbalance: roundTo(lrImbalance, 4),

    // === F31–F32: Pressed strain (with whisper guard) & spectral stasis ===
    lowToMidTiltDb: roundTo(lowToMidTiltDb, 2),
    midHighFlatness: roundTo(midHighFlatness, 4),
    meanSpectralFlux: roundTo(meanSpectralFlux, 5),

    // === v0.5 Neuroscience DSP Lenses: Arnal MPS roughness & nonlinear subharmonics ===
    mpsSpeech4_16: roundTo(mps.mpsSpeech4_16, 4),
    mpsRoughness30_150: roundTo(mps.mpsRoughness30_150, 4),
    mpsRoughToSpeechRatio: roundTo(mps.mpsRoughToSpeechRatio, 3),
    subharmonicRatio: roundTo(subharmonicRatio, 4),

    // === v0.6 Breath & Pause Profile ===
    activeDutyCycle: breath.activeDutyCycle,
    pauseCount: breath.pauseCount,
    meanPauseSec: breath.meanPauseSec,
    longestContinuousSec: breath.longestContinuousSec,
    breathlessWallRatio: breath.breathlessWallRatio,
    tailTruncatedAtEof,

    // === v0.9 Anti-Fog Live-vs-Synthetic Dynamics (F35–F40) ===
    bodyBand80_200Db: roundTo(bodyBand80_200Db, 2),
    hf4500_7000Db: roundTo(hf4500_7000Db, 2),
    hiBand2800_11000StdDb: roundTo(hiBand2800_11000StdDb, 2),
    centroidStdHz: roundTo(centroidStdHz, 1),
    hiToMidStdDb: roundTo(hiToMidStdDb, 2),
    relMelFluxStdDb: roundTo(relMelFluxStdDb, 2),
    midHiCorr: roundTo(midHiCorr, 3),
    specKurtMean: roundTo(specKurtMean, 1),
    syllPeakCount,
    syllIoiCv: roundTo(syllIoiCv, 3),
    frameCrestMean: roundTo(frameCrestMean, 3),
    waveSkewMean: roundTo(waveSkewMean, 3),

    // === v0.10 Prosodic & Articulatory Dynamics (F41–F48) ===
    f0SlopeSemi: roundTo(f0SlopeSemi, 3),
    syllPeakAmpCv: roundTo(syllPeakAmpCv, 3),
    internalUnvoicedRatio: roundTo(internalUnvoicedRatio, 4),
    hnrStdDb: roundTo(hnrStdDb, 2),
    mfccVelMean: roundTo(mfccVelMean, 3),
    f0CurvP90Semi: roundTo(f0CurvP90Semi, 3),
    pauseDurCv: roundTo(pauseDurCv, 3),
    onsetAttackCv: roundTo(onsetAttackCv, 3),

    // === v0.10 Acoustics, Codec, Micro-Expression & Listener Fatigue (F49–F64) ===
    lateReverbRatio: roundTo(lateReverbRatio, 4),
    preEchoRatio: roundTo(preEchoRatio, 4),
    spectralHoleDepthDb: roundTo(spectralHoleDepthDb, 2),
    midBandFluxJitter: roundTo(midBandFluxJitter, 3),
    effectiveCutoffHz: roundTo(effectiveCutoffHz, 1),
    noiseFloorPumping: roundTo(noiseFloorPumping, 4),
    voicedCoreFlatness: roundTo(voicedCoreFlatness, 4),
    waveKurtMean: roundTo(waveKurtMean, 2),
    tailDecayCv: roundTo(tailDecayCv, 3),
    phraseEndCount,
    upperMfccStd: roundTo(upperMfccStd, 3),
    proximityBoomRatio: roundTo(proximityBoomRatio, 4),
    maxSibilantRunSec: roundTo(maxSibilantRunSec, 3),
    vocalFryRatio: roundTo(vocalFryRatio, 4),
    maxIntraRunF0JumpSemi: roundTo(maxIntraRunF0JumpSemi, 2),
    stressTremorDepth: roundTo(stressTremorDepth, 4),
    earFatigueDensity: roundTo(earFatigueDensity, 4),

    // === v0.11 High-Frequency Auditory-Filter Phase Graininess (F65) ===
    hfBandWaveKurt: roundTo(hfBandWaveKurt, 3),
    hfBandWaveKurtCount,

    // === Measurement axes (F66–F70) ===
    voiceAttackMs: roundTo(phrase.voiceAttackMs, 1),
    voiceAttackCount: phrase.voiceAttackCount,
    voiceAttackSharpestMs: roundTo(phrase.voiceAttackSharpestMs, 1),
    voiceAttackTimeSec: roundTo(phrase.voiceAttackTimeSec, 3),
    burstVowelHfDeltaDb: roundTo(phrase.burstVowelHfDeltaDb, 2),
    burstVowelHfCount: phrase.burstVowelHfCount,
    burstVowelHfTimeSec: roundTo(phrase.burstVowelHfTimeSec, 3),
    nasalPeakPromDb: roundTo(phrase.nasalPeakPromDb, 2),
    nasalPeakCount: phrase.nasalPeakCount,
    nasalPeakTimeSec: roundTo(phrase.nasalPeakTimeSec, 3),
    resPeakRelDb: roundTo(phrase.resPeakRelDb, 2),
    resPeakPromDb: roundTo(phrase.resPeakPromDb, 2),
    resDipRelDb: roundTo(phrase.resDipRelDb, 2),
    resDipDepthDb: roundTo(phrase.resDipDepthDb, 2),
    resBandCount: phrase.resBandCount,

    // === Legato & Continuity Mirror axes (F71–F74) ===
    seamStepP85Db: roundTo(legato.seamStepP85Db, 2),
    seamStepMedDb: roundTo(legato.seamStepMedDb, 2),
    seamStepCount: legato.seamStepCount,
    seamPairCount: legato.seamPairCount,
    seamWorstTimeSec: roundTo(legato.seamWorstTimeSec, 3),
    cvHandoffP75Db: roundTo(legato.cvHandoffP75Db, 2),
    cvHandoffMedDb: roundTo(legato.cvHandoffMedDb, 2),
    cvHandoffCrestP75: roundTo(legato.cvHandoffCrestP75, 2),
    cvHandoffCount: legato.cvHandoffCount,
    cvHandoffRoughCount: legato.cvHandoffRoughCount,
    cvHandoffWorstTimeSec: roundTo(legato.cvHandoffWorstTimeSec, 3),
    sonorantGateP85Db: roundTo(legato.sonorantGateP85Db, 2),
    sonorantGateMedDb: roundTo(legato.sonorantGateMedDb, 2),
    sonorantCliffCount: legato.sonorantCliffCount,
    sonorantFrameCount: legato.sonorantFrameCount,
    sonorantWorstTimeSec: roundTo(legato.sonorantWorstTimeSec, 3),
    agcEffortSlopeDbPerSt: roundTo(legato.agcEffortSlopeDbPerSt, 3),
    agcOpposeRatio: roundTo(legato.agcOpposeRatio, 3),
    agcSwayP80Db: roundTo(legato.agcSwayP80Db, 2),
    agcVoicedF0StdSemi: roundTo(legato.agcVoicedF0StdSemi, 2),
    agcVoicedFrameCount: legato.agcVoicedFrameCount,
    agcWorstTimeSec: roundTo(legato.agcWorstTimeSec, 3),

    // === Next-Gen Kawaii Continuity, Mora Elasticity & Breath Mirrors (F75–F77) ===
    lpcF2JerkP85Bark: nextMirrors.lpcF2JerkP85Bark,
    lpcF2JerkMedBark: nextMirrors.lpcF2JerkMedBark,
    lpcGlideWarpCount: nextMirrors.lpcGlideWarpCount,
    lpcVoicedFrameCount: nextMirrors.lpcVoicedFrameCount,
    lpcWorstTimeSec: nextMirrors.lpcWorstTimeSec,
    moraNpvi: nextMirrors.moraNpvi,
    moraIoiCv: nextMirrors.moraIoiCv,
    phraseFinalStretchRatio: nextMirrors.phraseFinalStretchRatio,
    moraIntervalCount: nextMirrors.moraIntervalCount,
    moraWorstTimeSec: nextMirrors.moraWorstTimeSec,
    pauseFloorRelDb: nextMirrors.pauseFloorRelDb,
    prePauseFallMedMs: nextMirrors.prePauseFallMedMs,
    interiorPauseCount: nextMirrors.interiorPauseCount,
    deadPauseCount: nextMirrors.deadPauseCount,
    pauseWorstTimeSec: nextMirrors.pauseWorstTimeSec,

    // === v0.12 Pure-JS Mathematical Lenses (non-veto) ===
    bicoherenceMean: roundTo(bico.bicoherenceMean, 4),
    bicoherenceStd: roundTo(bico.bicoherenceStd, 4),
    scatteringSilkRatio: roundTo(scat.scatteringSilkRatio, 4),
    scatteringCoMod: roundTo(scat.scatteringCoMod, 4),
    f0PermEntropy: roundTo(f0PermEntropy, 4),
    rmsPermEntropy: roundTo(rmsPermEntropy, 4),
  };

  // --- v0.6 Voice Compass ("sound produced to be heard by someone, using a respiratory organ") ---
  // Compute MPS on the leading/trailing-silence-trimmed active span so trailing recording silence
  // never inflates 4–16 Hz modulation clarity (even on undulating signals).
  const compassMaxRms = frames.reduce((m, fr) => Math.max(m, finite(fr?.rms, 0)), 0);
  const compassThresh = Math.max(0.03, compassMaxRms * 0.12);
  let trimFirst = -1;
  let trimLast = -1;
  for (let i = 0; i < frames.length; i++) {
    if (finite(frames[i]?.rms, 0) >= compassThresh) {
      if (trimFirst < 0) trimFirst = i;
      trimLast = i;
    }
  }
  let activeMps = mps;
  if (trimFirst >= 0 && trimLast >= trimFirst && n > 0) {
    const s0 = Math.max(0, Math.min(n, Math.floor(finite(frames[trimFirst].timeSec, 0) * core.sampleRate)));
    const s1 = Math.max(
      s0,
      Math.min(n, Math.ceil((finite(frames[trimLast].timeSec, 0) + hopSec) * core.sampleRate))
    );
    if (s1 - s0 > 0 && (s0 > 0 || s1 < n)) {
      const trimmedSlice =
        typeof core.samples.subarray === "function"
          ? core.samples.subarray(s0, s1)
          : core.samples.slice(s0, s1);
      activeMps = computeMpsRoughness(trimmedSlice, core.sampleRate);
    }
  }
  featuresObj.activeMpsSpeech4_16 = roundTo(activeMps.mpsSpeech4_16, 4);
  featuresObj.activeMpsRoughness30_150 = roundTo(activeMps.mpsRoughness30_150, 4);
  const compass = computeVoiceCompass(frames, featuresObj, breath);
  featuresObj.respiratoryScore = compass.respiratoryScore;
  featuresObj.directnessScore = compass.directnessScore;

  // --- v0.7 Over-Sanitization / Living Imperfection Lens ---
  const sanitization = computeSanitizationIndex(featuresObj, breath);
  featuresObj.sanitizationScore = sanitization.sanitizationScore;

  // --- v0.12 Sound Kind (music/speech/whisper/ambient_fx) & Peacock 5-Feather Lens (non-veto) ---
  const kindInfo = computeSoundKind(frames, featuresObj);
  featuresObj.musicalityScore = kindInfo.musicalityScore;
  const peacock = computePeacockProfile(featuresObj, kindInfo);
  featuresObj.peacockSilk = peacock.silk;
  featuresObj.peacockIntimacy = peacock.intimacy;
  featuresObj.peacockDandy = peacock.dandy;
  featuresObj.peacockFragile = peacock.fragile;
  featuresObj.peacockAlive = peacock.alive;

  return featuresObj;
}

/**
 * Breath & Pause Profile: segments active sound islands (rms >= 0.03) and internal
 * breathing pauses (>= 0.06s) to distinguish silence, brief glances, phrased speech/music
 * with breathing room, and relentless breathless walls of sound.
 *
 * @param {Array<{ timeSec: number, rms: number }>} frames
 * @param {number} durationSec
 * @returns {{
 *   activeDutyCycle: number,
 *   pauseCount: number,
 *   meanPauseSec: number,
 *   longestContinuousSec: number,
 *   breathlessWallRatio: number,
 *   cadenceLabel: "silent" | "brief_glance" | "phrased_breath" | "continuous_wall",
 * }}
 */
export function computeBreathPauseProfile(frames, durationSec) {
  const dur = finite(durationSec, 0);
  if (!Array.isArray(frames) || frames.length === 0 || dur <= 0) {
    return {
      activeDutyCycle: 0,
      pauseCount: 0,
      meanPauseSec: 0,
      longestContinuousSec: 0,
      breathlessWallRatio: 0,
      cadenceLabel: "silent",
    };
  }

  const n = frames.length;
  const dt = n >= 2
    ? Math.max(1e-4, finite(frames[1].timeSec - frames[0].timeSec, 0.01))
    : Math.min(dur, 0.025);
  const ACTIVE_RMS = 0.03;
  const PAUSE_MIN_SEC = 0.06;

  let activeCount = 0;
  const activeFlags = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (finite(frames[i]?.rms, 0) >= ACTIVE_RMS) {
      activeFlags[i] = 1;
      activeCount++;
    }
  }

  if (activeCount === 0) {
    return {
      activeDutyCycle: 0,
      pauseCount: 0,
      meanPauseSec: 0,
      longestContinuousSec: 0,
      breathlessWallRatio: 0,
      cadenceLabel: "silent",
    };
  }

  const activeDutyCycle = Math.max(0, Math.min(1, activeCount / n));

  const islands = [];
  let i = 0;
  while (i < n) {
    if (activeFlags[i] === 1) {
      const start = i;
      while (i < n && activeFlags[i] === 1) i++;
      islands.push({ start, end: i - 1 });
    } else {
      i++;
    }
  }

  const pauses = [];
  const merged = [islands[0]];
  for (let k = 1; k < islands.length; k++) {
    const prev = merged[merged.length - 1];
    const curr = islands[k];
    const gapFrames = curr.start - prev.end - 1;
    const gapSec = gapFrames * dt;
    if (gapSec >= PAUSE_MIN_SEC) {
      pauses.push(gapSec);
      merged.push(curr);
    } else {
      prev.end = curr.end;
    }
  }

  const pauseCount = pauses.length;
  const meanPauseSec = pauseCount > 0 ? meanOf(pauses) : 0;

  let longestContinuousSec = 0;
  for (const run of merged) {
    const runSec = Math.min(dur, (run.end - run.start + 1) * dt);
    if (runSec > longestContinuousSec) longestContinuousSec = runSec;
  }

  const breathlessWallRatio = Math.max(0, Math.min(1, (longestContinuousSec - 2.0) / 3.0));

  let cadenceLabel;
  if (activeDutyCycle < 0.01) {
    cadenceLabel = "silent";
  } else if (longestContinuousSec >= 2.0 && (pauseCount === 0 || breathlessWallRatio >= 0.2)) {
    cadenceLabel = "continuous_wall";
  } else if (
    pauseCount === 0 &&
    (longestContinuousSec <= 0.25 || (activeDutyCycle <= 0.3 && longestContinuousSec <= 0.5))
  ) {
    cadenceLabel = "brief_glance";
  } else {
    cadenceLabel = "phrased_breath";
  }

  return {
    activeDutyCycle: roundTo(activeDutyCycle, 4),
    pauseCount,
    meanPauseSec: roundTo(meanPauseSec, 3),
    longestContinuousSec: roundTo(longestContinuousSec, 3),
    breathlessWallRatio: roundTo(breathlessWallRatio, 4),
    cadenceLabel,
  };
}

function clamp01(v) {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * Voice Compass (v0.6 diagnostic lens — NEVER a hard veto):
 * Decomposes the definition "a voice is a sound produced to be heard by someone,
 * using a respiratory organ" into two orthogonal [0, 1] axes:
 *   1. respiratoryScore: finite-lung phrasing & breath support + natural dynamic/breath arc
 *      + organic voiced-harmonic / breath coupling.
 *   2. directnessScore: communicative band focus (300–3500 Hz) + syllabic/call modulation
 *      clarity (4–16 Hz vs 30–150 Hz harshness/diffuse noise) + figure-ground clarity.
 *
 * @param {Array<object>} frames
 * @param {object|null} [features=null]
 * @param {object|null} [breathProfile=null]
 * @returns {{
 *   respiratoryScore: number,
 *   directnessScore: number,
 *   label: "addressed_breath" | "distant_or_private_breath" | "non_breath_signal" | "ambient_or_hollow",
 * }}
 */
export function computeVoiceCompass(frames, features = null, breathProfile = null) {
  const fList = Array.isArray(frames) ? frames : [];
  const feat = features && typeof features === "object" ? features : {};

  let durationSec = finite(feat.durationSec, 0);
  if (durationSec <= 0 && fList.length >= 2) {
    const dt = Math.max(1e-4, finite(fList[1].timeSec - fList[0].timeSec, 0.01));
    durationSec = Math.max(0, finite(fList[fList.length - 1].timeSec - fList[0].timeSec, 0) + dt);
  }

  const breath =
    breathProfile && typeof breathProfile === "object"
      ? breathProfile
      : computeBreathPauseProfile(fList, durationSec);

  const maxRms = fList.reduce((m, fr) => Math.max(m, finite(fr?.rms, 0)), 0);
  const activeThresh = Math.max(0.03, maxRms * 0.12);
  const activeFrames = fList.filter((fr) => finite(fr?.rms, 0) >= activeThresh);

  if (
    activeFrames.length === 0 ||
    finite(breath.activeDutyCycle, 0) < 0.01 ||
    (Number.isFinite(feat.peak) && feat.peak < 1e-4)
  ) {
    return {
      respiratoryScore: 0,
      directnessScore: 0,
      label: "ambient_or_hollow",
    };
  }

  // --- Shared fallbacks when called with partial/null features ---
  const activeRms = activeFrames.map((fr) => finite(fr.rms, 0));
  const voicedFrames = activeFrames.filter((fr) => Boolean(fr.voiced) && finite(fr.f0, 0) > 0);
  const voicedRatio = Number.isFinite(feat.voicedRatio)
    ? clamp01(feat.voicedRatio)
    : activeFrames.length > 0
      ? voicedFrames.length / activeFrames.length
      : 0;

  const meanActiveRms = meanOf(activeRms);
  const activeRmsCv = Number.isFinite(feat.activeRmsCv)
    ? Math.max(0, feat.activeRmsCv)
    : meanActiveRms > 1e-6
      ? stdOf(activeRms, meanActiveRms) / meanActiveRms
      : 0;

  let maxAttackSlope = Number.isFinite(feat.maxAttackSlope) ? Math.max(0, feat.maxAttackSlope) : 0;
  if (!Number.isFinite(feat.maxAttackSlope) && fList.length >= 2 && maxRms > 1e-6) {
    for (let i = 1; i < fList.length; i++) {
      const slope = (finite(fList[i].rms, 0) - finite(fList[i - 1].rms, 0)) / maxRms;
      if (slope > maxAttackSlope) maxAttackSlope = slope;
    }
  }

  let tailDecaySec = Number.isFinite(feat.tailDecaySec) ? Math.max(0, feat.tailDecaySec) : 0;
  if (!Number.isFinite(feat.tailDecaySec) && activeFrames.length >= 3) {
    const lastAct = activeFrames[activeFrames.length - 1];
    const tailRefRms = resolveTailRefRms(fList, maxRms);
    let highTime = lastAct.timeSec;
    for (let i = fList.length - 1; i >= 0; i--) {
      if (finite(fList[i].rms, 0) >= tailRefRms * 0.65) {
        highTime = finite(fList[i].timeSec, lastAct.timeSec);
        break;
      }
    }
    tailDecaySec = Math.max(0, finite(lastAct.timeSec, 0) - highTime);
  }

  let shimmer = Number.isFinite(feat.shimmer) ? Math.max(0, feat.shimmer) : 0;
  let jitter = Number.isFinite(feat.jitter) ? Math.max(0, feat.jitter) : 0;
  if ((!Number.isFinite(feat.shimmer) || !Number.isFinite(feat.jitter)) && voicedFrames.length >= 2) {
    let shSum = 0;
    let jiSum = 0;
    let cnt = 0;
    for (let i = 1; i < voicedFrames.length; i++) {
      const prev = voicedFrames[i - 1];
      const curr = voicedFrames[i];
      if (finite(curr.timeSec, 0) - finite(prev.timeSec, 0) <= 0.025) {
        shSum += Math.abs(curr.rms - prev.rms) / Math.max(prev.rms, 1e-6);
        jiSum += Math.abs(curr.f0 - prev.f0) / Math.max(prev.f0, 1);
        cnt++;
      }
    }
    if (!Number.isFinite(feat.shimmer)) shimmer = cnt > 0 ? shSum / cnt : 0;
    if (!Number.isFinite(feat.jitter)) jitter = cnt > 0 ? jiSum / cnt : 0;
  }

  let commonCauseCoupling = Number.isFinite(feat.commonCauseCoupling)
    ? clamp01(feat.commonCauseCoupling)
    : 0;
  if (!Number.isFinite(feat.commonCauseCoupling) && activeFrames.length >= 3) {
    const cHf = Math.abs(
      pearson(
        activeFrames.map((fr) => finite(fr.rms, 0)),
        activeFrames.map((fr) => finite(fr.hfRatio, 0))
      )
    );
    const cF0 =
      voicedFrames.length >= 4
        ? Math.abs(
            pearson(
              voicedFrames.map((fr) => finite(fr.rms, 0)),
              voicedFrames.map((fr) => finite(fr.f0, 0))
            )
          )
        : 0;
    commonCauseCoupling = clamp01(Math.max(cHf, cF0));
  }

  const meanSpectralFlatness = Number.isFinite(feat.meanSpectralFlatness)
    ? clamp01(feat.meanSpectralFlatness)
    : clamp01(meanOf(activeFrames.map((fr) => finite(fr.spectralFlatness, 0))));

  const meanTop1PeakShare = Number.isFinite(feat.meanTop1PeakShare) ? clamp01(feat.meanTop1PeakShare) : 0;
  const ioiCv = Number.isFinite(feat.ioiCv) ? Math.max(0, feat.ioiCv) : 0;
  const onsetCount = Number.isFinite(feat.onsetCount) ? feat.onsetCount : 0;

  let f0RangeSemitones = Number.isFinite(feat.f0RangeSemitones) ? Math.max(0, feat.f0RangeSemitones) : -1;
  if (f0RangeSemitones < 0 && voicedFrames.length >= 4) {
    const semi = voicedFrames.map((fr) => 12 * Math.log2(Math.max(fr.f0, 1) / 100));
    f0RangeSemitones = Math.max(0, percentile(semi, 0.95) - percentile(semi, 0.05));
  }

  // =========================================================================
  // Axis 1: respiratoryScore ("呼吸器を使ったもの" — Finite-Lung Signature)
  // Provenance note:
  //   - Literature-derived acoustic scales:
  //       * Breath-group phrasing 0.15s–2.5s (Lieberman 1967; Fuchs et al. 2013)
  //       * Natural vocal micro-variation (jitter/shimmer, Titze 1994)
  //   - Sub-component blend weights (0.28/0.36/0.36, 0.25/0.35/0.18/0.22,
  //     0.45/0.25/0.30) are heuristic v0.6–v0.8 engineering weights (not trained
  //     by regression); this axis is strictly a non-vetoing diagnostic lens.
  // =========================================================================
  const longestRun = Math.max(0, finite(breath.longestContinuousSec, 0));
  const breathlessWallRatio = clamp01(breath.breathlessWallRatio);

  // 1a. Finite-lung phrasing & breath support (biological range 0.15s–2.5s)
  let phraseLenScore;
  if (longestRun < 0.15) {
    phraseLenScore = clamp01(longestRun / 0.15);
  } else if (longestRun <= 2.5) {
    phraseLenScore = 1;
  } else {
    phraseLenScore = Math.max(0.2, 1 - (longestRun - 2.5) / 2.5);
  }
  const isMetronomic = onsetCount >= 4 && ioiCv < 0.06;
  const metronomicPenalty = isMetronomic ? 0.35 : 1;
  const lungSupport = clamp01(phraseLenScore * (1 - 0.45 * breathlessWallRatio) * metronomicPenalty);

  // 1b. Natural dynamic / breath arc ("時間の矢": smooth onset, natural taper, living micro-variation)
  const tailTruncated = finite(feat.tailTruncatedAtEof, 0) >= 0.5;
  const onsetSmooth = 1 - clamp01((maxAttackSlope - 0.35) / 0.65);
  const tailScore = tailTruncated ? 0.75 : clamp01(tailDecaySec / 0.16);
  const swellScore = clamp01(activeRmsCv / 0.45);
  const organicShimmer = clamp01((shimmer - 0.008) / 0.035) * (1 - 0.5 * clamp01((shimmer - 0.45) / 0.55));
  const organicJitter = clamp01((jitter - 0.0005) / 0.004) * (1 - 0.7 * clamp01((jitter - 0.08) / 0.14));
  const chaoticJitterDamp = 1 - 0.45 * clamp01((jitter - 0.10) / 0.15);
  const microVarScore = Math.max(organicShimmer, organicJitter) * chaoticJitterDamp;
  const gatePenalty = !tailTruncated && tailDecaySec < 0.015 ? 0.65 : 1;
  const breathArc = clamp01(
    (0.25 * onsetSmooth + 0.35 * tailScore + 0.18 * swellScore + 0.22 * microVarScore) * gatePenalty
  );

  // 1c. Organic voiced-harmonic / breath coupling (distinct from pure sine beep, unvoiced hiss, or flat static)
  const voicedSupport = clamp01(voicedRatio / 0.75);
  const harmonicWarmth = 1 - clamp01((meanSpectralFlatness - 0.12) / 0.45);
  const couplingSupport = clamp01(commonCauseCoupling / 0.65);
  const sterileTonePenalty = clamp01((meanTop1PeakShare - 0.60) / 0.28);
  const pitchLockedMask =
    voicedRatio > 0.4 && f0RangeSemitones >= 0 && f0RangeSemitones < 1.5
      ? 0.35 + 0.65 * clamp01(f0RangeSemitones / 1.5)
      : 1;
  const rigidElectronicMask =
    voicedRatio > 0.4 && jitter < 0.0008 && shimmer < 0.01 ? 0.35 : 1;
  const organicPhonation = clamp01(
    (0.45 * voicedSupport + 0.25 * harmonicWarmth + 0.30 * couplingSupport) *
      (1 - 0.85 * sterileTonePenalty) *
      pitchLockedMask *
      rigidElectronicMask
  );

  const respiratoryScore = clamp01(
    (0.28 * lungSupport + 0.36 * breathArc + 0.36 * organicPhonation) *
      (0.75 + 0.25 * pitchLockedMask)
  );

  // =========================================================================
  // Axis 2: directnessScore ("誰かに聞かせるために出した音" — Communicative Directness)
  // Provenance note:
  //   - 300–3500 Hz communicative speech band (ITU-T G.711 / P.56)
  //   - 4–16 Hz syllabic/call modulation vs 30–150 Hz roughness (Arnal et al. 2015)
  //   - Blend weights (0.34/0.34/0.32) are heuristic v0.6 engineering weights.
  // =========================================================================
  // 2a. Communicative band focus (300–3500 Hz intelligibility share vs rumble / hiss)
  let midOnlyRatio;
  if (Number.isFinite(feat.midOnlyRatio)) {
    midOnlyRatio = clamp01(feat.midOnlyRatio);
  } else {
    const meanCentroid = meanOf(activeFrames.map((fr) => finite(fr.spectralCentroidHz, 0)));
    midOnlyRatio =
      meanCentroid >= 300 && meanCentroid <= 3500
        ? 0.75
        : meanCentroid > 0
          ? clamp01(1 - Math.abs(Math.log2(Math.max(meanCentroid, 30) / 1100)) / 3.5)
          : 0;
  }
  const subBassRatio = Number.isFinite(feat.subBassRatio) ? clamp01(feat.subBassRatio) : 0;
  const rumblePenalty = 1 - 0.55 * clamp01((subBassRatio - 0.20) / 0.50);
  const bandFocus = clamp01(clamp01(midOnlyRatio / 0.50) * rumblePenalty);

  // Trim leading/trailing silence so forgetting to stop recording never inflates figure-ground or modulation scores
  let firstActiveIdx = -1;
  let lastActiveIdx = -1;
  for (let i = 0; i < fList.length; i++) {
    if (finite(fList[i]?.rms, 0) >= activeThresh) {
      if (firstActiveIdx < 0) firstActiveIdx = i;
      lastActiveIdx = i;
    }
  }
  const trimmedSpan =
    firstActiveIdx >= 0 && lastActiveIdx >= firstActiveIdx
      ? fList.slice(firstActiveIdx, lastActiveIdx + 1)
      : activeFrames;
  const trimmedRms = trimmedSpan.map((fr) => finite(fr.rms, 0));
  const meanTrimmedRms = meanOf(trimmedRms);
  const trimmedRmsCv = meanTrimmedRms > 1e-6 ? stdOf(trimmedRms, meanTrimmedRms) / meanTrimmedRms : 0;

  // 2b. Syllabic / call modulation clarity (4–16 Hz speech/call band vs 30–150 Hz harshness & diffuse noise)
  // Guard against trailing-silence step edges mimicking 4–16 Hz modulation on a flat constant tone
  const internalModGate = clamp01(
    Math.max((trimmedRmsCv - 0.06) / 0.14, finite(breath.pauseCount, 0) > 0 ? 1 : 0)
  );
  const mpsSpeech = Math.max(0, finite(feat.activeMpsSpeech4_16 ?? feat.mpsSpeech4_16, 0));
  const mpsRough = Math.max(0, finite(feat.activeMpsRoughness30_150 ?? feat.mpsRoughness30_150, 0));
  const mpsRatio =
    mpsSpeech + mpsRough > 1e-6
      ? mpsSpeech / (mpsSpeech + mpsRough * 1.5 + 0.015)
      : clamp01(activeRmsCv / 0.35) * 0.6;
  const nonDiffuse = 1 - clamp01((meanSpectralFlatness - 0.15) / 0.55);
  const modClarity = clamp01(clamp01(mpsRatio / 0.75) * nonDiffuse * internalModGate);

  // 2c. Figure-ground clarity (audibility + internal trimmed-span dynamic contrast + tonal SNR)
  let peak = Number.isFinite(feat.peak) ? Math.max(0, feat.peak) : 0;
  if (!Number.isFinite(feat.peak)) {
    for (const fr of fList) {
      const p = Math.max(Math.abs(finite(fr.peakPos, 0)), Math.abs(finite(fr.peakNeg, 0)));
      if (p > peak) peak = p;
    }
    if (peak <= 0) peak = maxRms;
  }
  const audibility = clamp01(peak / 0.12);
  const p90Rms = trimmedRms.length > 0 ? percentile(trimmedRms, 0.9) : maxRms;
  const p10Rms = trimmedRms.length > 0 ? percentile(trimmedRms, 0.1) : 0;
  const envContrast = p90Rms > 1e-6 ? clamp01((p90Rms - p10Rms) / p90Rms) : 0;
  const meanHnrDb = Number.isFinite(feat.meanVoicedHnrDb)
    ? feat.meanVoicedHnrDb
    : voicedFrames.length > 0
      ? meanOf(voicedFrames.map((fr) => finite(fr.hnrDb, 0)))
      : 0;
  const hnrClarity = voicedRatio > 0.1 ? clamp01((meanHnrDb + 5) / 25) : 0;
  const tonalClarity = Math.max(hnrClarity, 1 - meanSpectralFlatness);
  const figureGround = clamp01(audibility * (0.45 * envContrast + 0.55 * tonalClarity));

  const directnessScore = clamp01(
    0.42 * bandFocus + 0.28 * modClarity + 0.30 * figureGround
  );

  let label;
  if (respiratoryScore >= 0.5 && directnessScore >= 0.5) {
    label = "addressed_breath";
  } else if (respiratoryScore >= 0.5 && directnessScore < 0.5) {
    label = "distant_or_private_breath";
  } else if (respiratoryScore < 0.5 && directnessScore >= 0.5) {
    label = "non_breath_signal";
  } else {
    label = "ambient_or_hollow";
  }

  return {
    respiratoryScore: roundTo(respiratoryScore, 4),
    directnessScore: roundTo(directnessScore, 4),
    label,
  };
}

/**
 * Over-Sanitization / Living Imperfection Lens (v0.7 diagnostic lens — NEVER a hard veto):
 * Measures how heavily an audio signal has been smoothed, grid-snapped, brickwalled,
 * or stripped of living micro-variation ("完璧じゃない きれいに整えようとしてない").
 *
 * Combines 4 independent over-polishing cues:
 *   1. microErasure: jitter & shimmer pushed near zero on voiced audio
 *   2. pitchFlattening: narrow f0RangeSemitones (< 1.5 st) or autotune-like flatStepRatio
 *   3. dynamicFlattening: low activeRmsCv & low crestFactorDb (brickwalling)
 *   4. rhythmicSpectralRigidity: metronomic ioiCv (< 0.08 with onsetCount >= 4) or frozen meanSpectralFlux
 *
 * @param {object|null} features
 * @param {object|null} [breathProfile=null]
 * @returns {{
 *   sanitizationScore: number,
 *   imperfectionLabel: "silent" | "alive_unpolished" | "balanced" | "over_sanitized",
 *   cues: {
 *     microErasure: number,
 *     pitchFlattening: number,
 *     dynamicFlattening: number,
 *     rhythmicSpectralRigidity: number,
 *   }
 * }}
 */
export function computeSanitizationIndex(features, breathProfile = null) {
  const feat = features && typeof features === "object" ? features : null;
  const activeFrames = feat ? finite(feat.activeFrameCount, 0) : 0;
  const peak = feat ? finite(feat.peak, 0) : 0;
  const isSilent =
    !feat ||
    activeFrames <= 0 ||
    peak < 1e-4 ||
    (breathProfile && breathProfile.cadenceLabel === "silent");

  if (isSilent) {
    return {
      sanitizationScore: 0,
      imperfectionLabel: "silent",
      cues: {
        microErasure: 0,
        pitchFlattening: 0,
        dynamicFlattening: 0,
        rhythmicSpectralRigidity: 0,
      },
    };
  }

  const voicedRatio = clamp01(finite(feat.voicedRatio, 0));
  const voicedGate = clamp01((voicedRatio - 0.1) / 0.3);

  // 1. Micro-variation erasure (sterile smoothness in jitter & shimmer)
  const jitter = Math.max(0, finite(feat.jitter, 0));
  const shimmer = Math.max(0, finite(feat.shimmer, 0));
  const jitterErasure = 1 - clamp01((jitter - 0.0004) / 0.0056);
  const shimmerErasure = 1 - clamp01((shimmer - 0.006) / 0.044);
  const microErasure = clamp01(voicedGate * (0.55 * jitterErasure + 0.45 * shimmerErasure));

  // 2. Pitch / prosody flattening or grid-snapping
  const f0Range = Math.max(0, finite(feat.f0RangeSemitones, 0));
  const flatStepRatio = clamp01(finite(feat.flatStepRatio, 0));
  const narrowF0 = 1 - clamp01(f0Range / 1.5);
  const gridSnap = clamp01((flatStepRatio - 0.45) / 0.45);
  const pitchFlattening = clamp01(voicedGate * Math.max(narrowF0, gridSnap));

  // 3. Dynamic flattening / brickwalling
  const activeRmsCv = Math.max(0, finite(feat.activeRmsCv, 0));
  const crestFactorDb = Math.max(0, finite(feat.crestFactorDb, 0));
  const lowCv = 1 - clamp01((activeRmsCv - 0.05) / 0.18);
  const lowCrest = 1 - clamp01((crestFactorDb - 2.0) / 4.0);
  const dynamicFlattening = clamp01(0.55 * lowCv + 0.45 * lowCrest);

  // 4. Rhythmic / spectral rigidity
  const onsetCount = Math.max(0, finite(feat.onsetCount, 0));
  const ioiCv = Math.max(0, finite(feat.ioiCv, 0));
  const meanSpectralFlux = Math.max(0, finite(feat.meanSpectralFlux, 0));
  const metronomic = onsetCount >= 4 ? clamp01((0.08 - ioiCv) / 0.08) : 0;
  const frozenFlux = 1 - clamp01((meanSpectralFlux - 0.0002) / 0.0013);
  const rhythmicSpectralRigidity = clamp01(Math.max(metronomic, frozenFlux));

  const weightedMean =
    0.28 * microErasure +
    0.30 * pitchFlattening +
    0.22 * dynamicFlattening +
    0.20 * rhythmicSpectralRigidity;
  const sortedCues = [
    microErasure,
    pitchFlattening,
    dynamicFlattening,
    rhythmicSpectralRigidity,
  ].sort((a, b) => b - a);
  const top2Mean = 0.5 * (sortedCues[0] + sortedCues[1]);
  const sanitizationScore = clamp01(0.65 * weightedMean + 0.35 * top2Mean);

  let imperfectionLabel;
  if (sanitizationScore < 0.35) {
    imperfectionLabel = "alive_unpolished";
  } else if (sanitizationScore < 0.60) {
    imperfectionLabel = "balanced";
  } else {
    imperfectionLabel = "over_sanitized";
  }

  return {
    sanitizationScore: roundTo(sanitizationScore, 4),
    imperfectionLabel,
    cues: {
      microErasure: roundTo(microErasure, 4),
      pitchFlattening: roundTo(pitchFlattening, 4),
      dynamicFlattening: roundTo(dynamicFlattening, 4),
      rhythmicSpectralRigidity: roundTo(rhythmicSpectralRigidity, 4),
    },
  };
}

/**
 * Time-Segmented Mirror: divides audio into compact windows (default 0.5s) and tracks
 * per-window Presence (voiced/HNR/coupling) vs MPS 30–150Hz Roughness vs median F0 so LLMs
 * can inspect coexisting kawaii + unkawaii across time.
 *
 * @param {object|null} profile - AudioProfile from extractAudioProfile (extracted automatically if null)
 * @param {Float32Array|ArrayLike<number>} samples
 * @param {number} sampleRate
 * @param {{ windowSec?: number }} [opts={ windowSec: 0.5 }]
 */
export function extractSegmentTimeline(profile, samples, sampleRate, opts = { windowSec: 0.5 }) {
  const sr = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : (profile?.sampleRate || 24000);
  const sig = samples ?? new Float32Array(0);
  const n = sig.length;
  const durationSec = n > 0 ? n / sr : finite(profile?.durationSec, 0);
  const windowSec = Math.max(0.1, Math.min(5.0, finite(opts?.windowSec, 0.5)));

  const prof = profile && Array.isArray(profile.frames)
    ? profile
    : extractAudioProfile(sig, sr);
  const frames = prof.frames || [];
  const breath = computeBreathPauseProfile(frames, durationSec);

  const segments = [];
  if (durationSec <= 0 || n === 0) {
    const voiceCompass = computeVoiceCompass(frames, { durationSec: 0, peak: 0 }, breath);
    return {
      schema: "unkawaii_timeline/v0.5",
      windowSec: roundTo(windowSec, 3),
      durationSec: 0,
      sampleRate: sr,
      breath,
      voiceCompass,
      segments,
    };
  }

  const numWindows = Math.max(1, Math.ceil(durationSec / windowSec));
  for (let w = 0; w < numWindows; w++) {
    const startSec = w * windowSec;
    const endSec = Math.min(durationSec, (w + 1) * windowSec);
    if (endSec - startSec < 0.02 && w > 0) break;

    const s0 = Math.max(0, Math.floor(startSec * sr));
    const s1 = Math.min(n, Math.ceil(endSec * sr));
    const slice = typeof sig.subarray === "function" ? sig.subarray(s0, s1) : sig.slice(s0, s1);
    const mps = computeMpsRoughness(slice, sr);

    const winFrames = frames.filter((f) => f.timeSec >= startSec && f.timeSec < endSec + (w === numWindows - 1 ? 1e-6 : 0));
    const activeWin = winFrames.filter((f) => f.rms >= 0.03);
    const activeRatio = winFrames.length > 0 ? activeWin.length / winFrames.length : 0;
    const voicedWin = activeWin.filter((f) => f.voiced && f.f0 > 0);
    const voicedRatio = activeWin.length > 0 ? voicedWin.length / activeWin.length : 0;
    const meanHnrDb = voicedWin.length > 0 ? meanOf(voicedWin.map((f) => f.hnrDb)) : 0;
    const medianF0 = voicedWin.length > 0 ? median(voicedWin.map((f) => f.f0)) : 0;
    const meanRms = winFrames.length > 0 ? meanOf(winFrames.map((f) => f.rms)) : 0;

    let coupling = 0;
    if (activeWin.length >= 3) {
      const cHf = Math.abs(pearson(activeWin.map((f) => f.rms), activeWin.map((f) => f.hfRatio)));
      const cF0 = voicedWin.length >= 3
        ? Math.abs(pearson(voicedWin.map((f) => f.rms), voicedWin.map((f) => f.f0)))
        : 0;
      coupling = Math.max(cHf, cF0);
    }

    const hnrNorm = Math.max(0, Math.min(1, (meanHnrDb + 5) / 30));
    const presence = activeWin.length > 0
      ? Math.max(0, Math.min(1, 0.45 * voicedRatio + 0.35 * hnrNorm * (voicedRatio > 0 ? 1 : 0) + 0.2 * coupling))
      : 0;

    segments.push({
      startSec: roundTo(startSec, 2),
      endSec: roundTo(endSec, 2),
      presence: roundTo(presence, 3),
      activeRatio: roundTo(activeRatio, 3),
      voicedRatio: roundTo(voicedRatio, 3),
      meanHnrDb: roundTo(meanHnrDb, 1),
      coupling: roundTo(coupling, 3),
      mpsSpeech4_16: roundTo(mps.mpsSpeech4_16, 4),
      mpsRoughness30_150: roundTo(mps.mpsRoughness30_150, 4),
      medianF0: roundTo(medianF0, 1),
      rms: roundTo(meanRms, 3),
    });
  }

  // Share exact full-clip features so Voice Compass matches extractFeatures bit-for-bit
  const fullFeatures =
    opts?.features && typeof opts.features === "object"
      ? opts.features
      : extractFeatures(sig, sr);
  const voiceCompass =
    Number.isFinite(fullFeatures?.respiratoryScore) && Number.isFinite(fullFeatures?.directnessScore)
      ? {
          respiratoryScore: fullFeatures.respiratoryScore,
          directnessScore: fullFeatures.directnessScore,
          label:
            fullFeatures.respiratoryScore >= 0.5 && fullFeatures.directnessScore >= 0.5
              ? "addressed_breath"
              : fullFeatures.respiratoryScore >= 0.5
                ? "distant_or_private_breath"
                : fullFeatures.directnessScore >= 0.5
                  ? "non_breath_signal"
                  : "ambient_or_hollow",
        }
      : computeVoiceCompass(frames, fullFeatures, breath);

  return {
    schema: "unkawaii_timeline/v0.5",
    windowSec: roundTo(windowSec, 3),
    durationSec: roundTo(durationSec, 3),
    sampleRate: sr,
    breath,
    voiceCompass,
    segments,
  };
}

/**
 * Sound Kind classifier (non-veto): distinguishes music (sustained pitch plateaus &
 * stable timbre), voiced speech, soft whisper (unvoiced 4–16 Hz speech modulation),
 * ambient/FX, and silence — zero extra FFT.
 *
 * @param {Array<object>} frames
 * @param {object} features
 * @returns {{
 *   soundKind: "music" | "speech" | "whisper" | "ambient_fx" | "silent",
 *   musicalityScore: number,
 *   pitchPlateauRatio: number,
 * }}
 */
export function computeSoundKind(frames, features) {
  const feat = features && typeof features === "object" ? features : null;
  const activeFrames = feat ? finite(feat.activeFrameCount, 0) : 0;
  const peak = feat ? finite(feat.peak, 0) : 0;
  if (!feat || activeFrames <= 0 || peak < 1e-4) {
    return { soundKind: "silent", musicalityScore: 0, pitchPlateauRatio: 0 };
  }

  let pairs = 0;
  let steady = 0;
  if (Array.isArray(frames) && frames.length >= 2) {
    for (let i = 1; i < frames.length; i++) {
      const cur = frames[i];
      const prev = frames[i - 1];
      if (cur && prev && cur.voiced && prev.voiced && cur.f0 > 50 && prev.f0 > 50) {
        pairs++;
        const dSemi = Math.abs(12 * Math.log2(cur.f0 / prev.f0));
        if (dSemi < 0.25) steady++;
      }
    }
  }
  const pitchPlateauRatio = pairs >= 5 ? steady / pairs : 0;
  const mfccV = finite(feat.mfccVelMean, 1.2);
  const mps4 = finite(feat.activeMpsSpeech4_16, finite(feat.mpsSpeech4_16, 0));
  const voicedRatio = finite(feat.voicedRatio, 0);

  const musicalityScore =
    voicedRatio >= 0.35
      ? clamp01(
          0.45 * clamp01((pitchPlateauRatio - 0.55) / 0.35) +
            0.35 * clamp01((1.15 - mfccV) / 0.65) +
            0.20 * clamp01((0.14 - mps4) / 0.10)
        )
      : 0;

  let soundKind = "ambient_fx";
  if (musicalityScore >= 0.55) soundKind = "music";
  else if (voicedRatio >= 0.35) soundKind = "speech";
  else if (mps4 >= 0.08) soundKind = "whisper";

  return {
    soundKind,
    musicalityScore: roundTo(musicalityScore, 4),
    pitchPlateauRatio: roundTo(pitchPlateauRatio, 4),
  };
}

/**
 * Peacock 5-Feather Vocal Artistry Profile (non-veto freedom map, v0.12).
 * Maps existing acoustic features onto 5 orthogonal artistic dimensions rather than
 * collapsing diverse vocal charms into a single scalar:
 *   - silk     (色艶): low 30–150 Hz roughness ratio, clear harmonic focus, smooth HF phase
 *   - intimacy (親密/セクシー): close warm proximity, expressive pause elasticity, low strain
 *   - dandy    (ダンディ): deep low register + rich 80–200 Hz chest body
 *   - fragile  (儚さ): delicate breath/air, unvoiced softness, light dynamic contrast
 *   - alive    (生身): Voice Compass presence (RESP x DIR) x unpolished living texture (1 - SAN)
 *
 * @param {object} features
 * @param {{ soundKind?: string, musicalityScore?: number } | null} [soundKindInfo]
 * @returns {{
 *   silk: number,
 *   intimacy: number,
 *   dandy: number,
 *   fragile: number,
 *   alive: number,
 *   dominantFeather: "silk" | "intimacy" | "dandy" | "fragile" | "alive" | "silent",
 * }}
 */

/**
 * F75–F77 Next-Gen Kawaii Continuity, Prosodic Elasticity & Respiratory Pause Mirrors (v0.14.0)
 *   - F75: Pure-JS order-10 Levinson-Durbin LPC F1/F2 Bark trajectory curvature & spurious palatal glide count
 *   - F76: Intra-phrase vocalic nucleus nPVI, IOI CV & phrase-final lengthening elasticity
 *   - F77: Interior inter-phrase pause respiratory floor (dB rel peak) & pre-pause exhalation release
 */
function computeNextGenKawaiiMirrors(norm, sampleRate, frames, frameExtras, dbMat, maxRms) {
  const empty = {
    lpcF2JerkP85Bark: 0,
    lpcF2JerkMedBark: 0,
    lpcGlideWarpCount: 0,
    lpcVoicedFrameCount: 0,
    lpcWorstTimeSec: 0,
    moraNpvi: 22,
    moraIoiCv: 0.22,
    phraseFinalStretchRatio: 1.22,
    moraIntervalCount: 0,
    moraWorstTimeSec: 0,
    pauseFloorRelDb: -38,
    prePauseFallMedMs: 48,
    interiorPauseCount: 0,
    deadPauseCount: 0,
    pauseWorstTimeSec: 0,
  };
  if (
    !norm ||
    norm.length < 1024 ||
    !Number.isFinite(sampleRate) ||
    sampleRate < 6000 ||
    !Array.isArray(frames) ||
    frames.length < 10 ||
    !Array.isArray(dbMat) ||
    dbMat.length !== frames.length
  ) {
    return empty;
  }

  const activeThr = Math.max(0.025, maxRms * 0.12);
  const dtFrame = frames.length >= 2 ? Math.max(1e-3, frames[1].timeSec - frames[0].timeSec) : 0.01;

  // --- 1. Pure-JS Levinson-Durbin LPC (order 10 at ~8 kHz) for F75 ---
  const decim = Math.max(1, Math.round(sampleRate / 8000));
  const srLpc = sampleRate / decim;
  const nDec = Math.floor(norm.length / decim);
  const pre = new Float32Array(nDec);
  let prevDec = 0;
  for (let i = 0; i < nDec; i++) {
    const idx = i * decim;
    let s = norm[idx];
    if (decim >= 2 && idx >= 2 && idx + 2 < norm.length) {
      s = 0.1 * norm[idx - 2] + 0.2 * norm[idx - 1] + 0.4 * norm[idx] + 0.2 * norm[idx + 1] + 0.1 * norm[idx + 2];
    }
    pre[i] = s - 0.96 * prevDec;
    prevDec = s;
  }

  const winLen = Math.max(64, Math.round(0.025 * srLpc));
  const halfWin = winLen >> 1;
  const ham = new Float32Array(winLen);
  for (let n = 0; n < winLen; n++) {
    ham[n] = 0.54 - 0.46 * Math.cos((2 * Math.PI * n) / Math.max(1, winLen - 1));
  }
  const pOrder = 8; // 4 conjugate pole pairs at ~8 kHz Nyquist (F1, F2, F3, F4)
  const lagWin = new Float64Array(pOrder + 1);
  lagWin[0] = 1.0008;
  for (let k = 1; k <= pOrder; k++) {
    // Tohkura (1978) Gaussian lag window (~120 Hz bandwidth expansion suppresses F0 harmonic capture)
    const bwTerm = (Math.PI * 120 * k) / srLpc;
    lagWin[k] = Math.exp(-0.5 * bwTerm * bwTerm);
  }
  const hzToBark = (hz) => (26.81 * hz) / (1960 + hz) - 0.53;
  const percentileSorted = (arr, q) => {
    if (!arr.length) return 0;
    const pos = Math.max(0, Math.min(arr.length - 1, q * (arr.length - 1)));
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return lo === hi ? arr[lo] : arr[lo] + (pos - lo) * (arr[hi] - arr[lo]);
  };

  const z2Raw = new Float32Array(frames.length).fill(NaN);
  const vMask = new Uint8Array(frames.length);
  const rLag = new Float64Array(pOrder + 1);
  const aCur = new Float64Array(pOrder + 1);
  const aPrev = new Float64Array(pOrder + 1);
  const rootRe = new Float64Array(pOrder);
  const rootIm = new Float64Array(pOrder);
  const winBuf = new Float32Array(winLen);
  let prevZ2 = NaN;
  let prevZ2Idx = -99;

  for (let i = 0; i < frames.length; i++) {
    if (!frames[i].voiced || frames[i].rms < activeThr * 0.45) continue;
    const cIdx = Math.round(frames[i].timeSec * srLpc);
    const s0 = cIdx - halfWin;
    if (s0 < 0 || s0 + winLen > nDec) continue;

    for (let n = 0; n < winLen; n++) winBuf[n] = pre[s0 + n] * ham[n];
    for (let k = 0; k <= pOrder; k++) {
      let sum = 0;
      for (let n = 0; n < winLen - k; n++) sum += winBuf[n] * winBuf[n + k];
      rLag[k] = sum * lagWin[k];
    }
    if (!(rLag[0] > 1e-9)) continue;

    let err = rLag[0];
    aCur.fill(0);
    aPrev.fill(0);
    for (let m = 1; m <= pOrder; m++) {
      let acc = rLag[m];
      for (let j = 1; j < m; j++) acc += aPrev[j] * rLag[m - j];
      const kappa = -acc / Math.max(1e-12, err);
      if (Math.abs(kappa) >= 0.999) break;
      aCur[m] = kappa;
      for (let j = 1; j < m; j++) aCur[j] = aPrev[j] + kappa * aPrev[m - j];
      err *= 1 - kappa * kappa;
      for (let j = 1; j <= m; j++) aPrev[j] = aCur[j];
    }

    // Durand-Kerner simultaneous complex root solver for A(z) = z^p + a_1 z^(p-1) + ... + a_p = 0
    for (let k = 0; k < pOrder; k++) {
      const ang = (2 * Math.PI * (k + 0.37)) / pOrder;
      rootRe[k] = 0.86 * Math.cos(ang);
      rootIm[k] = 0.86 * Math.sin(ang);
    }
    for (let it = 0; it < 18; it++) {
      let maxDelta = 0;
      for (let k = 0; k < pOrder; k++) {
        const zr = rootRe[k];
        const zi = rootIm[k];
        // Horner evaluation of P(z)
        let pr = 1;
        let pi = 0;
        for (let m = 1; m <= pOrder; m++) {
          const nr = pr * zr - pi * zi + aCur[m];
          const ni = pr * zi + pi * zr;
          pr = nr;
          pi = ni;
        }
        let dr = 1;
        let di = 0;
        for (let j = 0; j < pOrder; j++) {
          if (j === k) continue;
          const qr = zr - rootRe[j];
          const qi = zi - rootIm[j];
          const nr = dr * qr - di * qi;
          const ni = dr * qi + di * qr;
          dr = nr;
          di = ni;
        }
        const denom = dr * dr + di * di;
        if (denom > 1e-18) {
          const stepR = (pr * dr + pi * di) / denom;
          const stepI = (pi * dr - pr * di) / denom;
          rootRe[k] -= stepR;
          rootIm[k] -= stepI;
          const d2 = stepR * stepR + stepI * stepI;
          if (d2 > maxDelta) maxDelta = d2;
        }
      }
      if (maxDelta < 1e-12) break;
    }

    // Collect upper-half-plane vocal-tract poles sorted by frequency
    const poles = [];
    for (let k = 0; k < pOrder; k++) {
      if (rootIm[k] <= 0.015) continue;
      const mag = Math.hypot(rootRe[k], rootIm[k]);
      if (mag < 0.55 || mag >= 1.02) continue;
      const hz = (Math.atan2(rootIm[k], rootRe[k]) * srLpc) / (2 * Math.PI);
      const bw = (-Math.log(Math.min(0.9995, mag)) * srLpc) / Math.PI;
      if (hz >= 200 && hz <= 3550 && bw <= 750) poles.push({ hz, bw, bark: hzToBark(hz) });
    }
    poles.sort((a, b) => a.hz - b.hz);

    if (poles.length >= 2) {
      const f1 = poles[0].hz < 960 ? poles[0] : { hz: 500 };
      const cands = poles.filter((p) => p.hz >= Math.max(850, f1.hz + 240) && p.hz <= 3050);
      if (cands.length > 0) {
        let chosen = cands[0];
        if (cands.length > 1 && Number.isFinite(prevZ2) && i - prevZ2Idx <= 2) {
          let bestCost = 1e9;
          for (const c of cands) {
            const cost = Math.abs(c.bark - prevZ2) + 0.0022 * c.bw;
            if (cost < bestCost) {
              bestCost = cost;
              chosen = c;
            }
          }
        }
        z2Raw[i] = chosen.bark;
        vMask[i] = 1;
        prevZ2 = chosen.bark;
        prevZ2Idx = i;
      }
    }
  }

  // 5-point Savitzky-Golay / binomial smoothing removes pitch-synchronous ripple (<20ms) while preserving >=30ms palatal warps
  const z2 = new Float32Array(z2Raw);
  for (let i = 2; i + 2 < frames.length; i++) {
    if (vMask[i - 2] && vMask[i - 1] && vMask[i] && vMask[i + 1] && vMask[i + 2]) {
      z2[i] = 0.1 * z2Raw[i - 2] + 0.25 * z2Raw[i - 1] + 0.3 * z2Raw[i] + 0.25 * z2Raw[i + 1] + 0.1 * z2Raw[i + 2];
    }
  }

  const jerks = [];
  let warpCount = 0;
  let lastWarpIdx = -10;
  let worstJerk = -1;
  let lpcWorstTimeSec = 0;
  let lpcVoicedFrameCount = 0;
  for (let i = 0; i < frames.length; i++) if (vMask[i]) lpcVoicedFrameCount++;

  for (let i = 2; i + 2 < frames.length; i++) {
    if (!(vMask[i - 2] && vMask[i - 1] && vMask[i] && vMask[i + 1] && vMask[i + 2])) continue;
    const jerk20 = 0.5 * Math.abs(z2[i + 2] - 2 * z2[i] + z2[i - 2]);
    jerks.push(jerk20);
    if (jerk20 > worstJerk) {
      worstJerk = jerk20;
      lpcWorstTimeSec = frames[i].timeSec;
    }

    // Spurious 30ms palatal/velar hump or staircase kink inside continuous voicing
    let isHump = false;
    if (i >= 3 && i + 3 < frames.length && vMask[i - 3] && vMask[i + 3]) {
      const dLeft = z2[i] - z2[i - 3];
      const dRight = z2[i] - z2[i + 3];
      const baseSpan = Math.abs(z2[i + 3] - z2[i - 3]);
      if (dLeft * dRight > 0 && Math.abs(dLeft) >= 0.62 && Math.abs(dRight) >= 0.62 && Math.min(Math.abs(dLeft), Math.abs(dRight)) > 0.65 * baseSpan) {
        isHump = true;
      }
    }
    if ((isHump || jerk20 >= 0.68) && i - lastWarpIdx >= 6) {
      warpCount++;
      lastWarpIdx = i;
      if (isHump && jerk20 + 0.3 > worstJerk) {
        worstJerk = jerk20 + 0.3;
        lpcWorstTimeSec = frames[i].timeSec;
      }
    }
  }
  jerks.sort((a, b) => a - b);
  const lpcF2JerkP85Bark = jerks.length > 0 ? roundTo(percentileSorted(jerks, 0.90), 3) : 0;
  const lpcF2JerkMedBark = jerks.length > 0 ? roundTo(percentileSorted(jerks, 0.5), 3) : 0;

  // --- 2. F76: Mora Nucleus Elasticity (nPVI, IOI CV & Phrase-Final Lengthening) ---
  const nBands = dbMat[0]?.length || 0;
  const vBandRaw = new Float32Array(frames.length).fill(-95);
  for (let i = 0; i < frames.length; i++) {
    if (frames[i].voiced && frames[i].rms >= activeThr * 0.45 && nBands >= 28) {
      let s = 0;
      for (let b = 8; b <= 26; b++) s += dbMat[i][b];
      vBandRaw[i] = s / 19;
    }
  }
  const vBandSm = new Float32Array(frames.length);
  for (let i = 0; i < frames.length; i++) {
    const w0 = vBandRaw[Math.max(0, i - 2)];
    const w1 = vBandRaw[Math.max(0, i - 1)];
    const w2 = vBandRaw[i];
    const w3 = vBandRaw[Math.min(frames.length - 1, i + 1)];
    const w4 = vBandRaw[Math.min(frames.length - 1, i + 2)];
    vBandSm[i] = 0.1 * w0 + 0.25 * w1 + 0.3 * w2 + 0.25 * w3 + 0.1 * w4;
  }

  // Group into contiguous speech phrases (bridging unvoiced gaps < 140 ms)
  const isAct = frames.map((f) => f.voiced || f.rms >= activeThr * 0.55);
  const maxBridge = Math.max(2, Math.round(0.14 / dtFrame));
  const phrSpans = [];
  let pStart = -1;
  let lastAct = -1;
  for (let i = 0; i < frames.length; i++) {
    if (isAct[i]) {
      if (pStart < 0) pStart = i;
      lastAct = i;
    } else if (pStart >= 0 && i - lastAct > maxBridge) {
      phrSpans.push([pStart, lastAct]);
      pStart = -1;
    }
  }
  if (pStart >= 0) phrSpans.push([pStart, lastAct]);

  const allIois = [];
  const pviTerms = [];
  const stretchRatios = [];
  let moraWorstTimeSec = 0;
  let minPairDiff = 999;
  const minPeakGap = Math.max(8, Math.round(0.085 / dtFrame));

  for (const [ps, pe] of phrSpans) {
    if ((pe - ps) * dtFrame < 0.32) continue;
    let phrMaxDb = -95;
    for (let i = ps; i <= pe; i++) if (vBandSm[i] > phrMaxDb) phrMaxDb = vBandSm[i];
    if (phrMaxDb <= -80) continue;

    const peaks = [];
    for (let i = ps + 2; i <= pe - 2; i++) {
      if (!frames[i].voiced || vBandSm[i] < phrMaxDb - 18) continue;
      if (
        vBandSm[i] >= vBandSm[i - 1] &&
        vBandSm[i] >= vBandSm[i + 1] &&
        vBandSm[i] > Math.min(vBandSm[i - 2], vBandSm[i + 2]) + 0.45
      ) {
        if (peaks.length === 0 || i - peaks[peaks.length - 1] >= minPeakGap) {
          peaks.push(i);
        } else if (vBandSm[i] > vBandSm[peaks[peaks.length - 1]]) {
          peaks[peaks.length - 1] = i;
        }
      }
    }

    const phrIois = [];
    for (let k = 1; k < peaks.length; k++) {
      const ioi = (peaks[k] - peaks[k - 1]) * dtFrame;
      if (ioi >= 0.08 && ioi <= 0.38) phrIois.push({ ioi, t: frames[peaks[k]].timeSec });
    }
    for (const item of phrIois) allIois.push(item.ioi);
    for (let k = 1; k < phrIois.length; k++) {
      const d1 = phrIois[k - 1].ioi;
      const d2 = phrIois[k].ioi;
      const pvi = (100 * Math.abs(d1 - d2)) / Math.max(1e-6, 0.5 * (d1 + d2));
      pviTerms.push(pvi);
      if (pvi < minPairDiff) {
        minPairDiff = pvi;
        moraWorstTimeSec = phrIois[k].t;
      }
    }

    // Measure phrase-final vowel sustain + last IOI vs phrase-medial median
    if (peaks.length >= 3) {
      const holdDurs = peaks.map((pk) => {
        const thr = vBandSm[pk] - 7.5;
        let l = pk, r = pk;
        while (l > ps && frames[l - 1].voiced && vBandSm[l - 1] >= thr) l--;
        while (r < pe && frames[r + 1].voiced && vBandSm[r + 1] >= thr) r++;
        return Math.max(dtFrame, (r - l + 1) * dtFrame);
      });
      const medialHolds = holdDurs.slice(0, -1).sort((a, b) => a - b);
      const medHold = percentileSorted(medialHolds, 0.5);
      const holdRatio = holdDurs[holdDurs.length - 1] / Math.max(0.03, medHold);
      let ioiRatio = holdRatio;
      if (phrIois.length >= 2) {
        const medIois = phrIois.slice(0, -1).map((x) => x.ioi).sort((a, b) => a - b);
        ioiRatio = phrIois[phrIois.length - 1].ioi / Math.max(0.06, percentileSorted(medIois, 0.5));
      }
      stretchRatios.push(Math.max(holdRatio, ioiRatio));
    }
  }

  let moraNpvi = 22;
  let moraIoiCv = 0.22;
  if (allIois.length >= 3) {
    const meanIoi = allIois.reduce((s, x) => s + x, 0) / allIois.length;
    const varIoi = allIois.reduce((s, x) => s + (x - meanIoi) * (x - meanIoi), 0) / allIois.length;
    moraIoiCv = roundTo(Math.sqrt(varIoi) / Math.max(1e-6, meanIoi), 3);
    if (pviTerms.length >= 2) {
      moraNpvi = roundTo(pviTerms.reduce((s, x) => s + x, 0) / pviTerms.length, 2);
    }
  }
  const phraseFinalStretchRatio =
    stretchRatios.length > 0
      ? roundTo(stretchRatios.reduce((s, x) => s + x, 0) / stretchRatios.length, 3)
      : 1.22;

  // --- 3. F77: Interior Inter-Phrase Pause Respiratory Life vs Dead Digital Vacuum ---
  const validPhrases = phrSpans.filter(([ps, pe]) => {
    if ((pe - ps + 1) * dtFrame < 0.2) return false;
    let vCnt = 0;
    for (let i = ps; i <= pe; i++) if (frames[i].voiced) vCnt++;
    return vCnt >= Math.max(8, Math.round(0.12 / dtFrame));
  });

  const pauseFloors = [];
  const fallTimesMs = [];
  let deadPauseCount = 0;
  let pauseWorstTimeSec = 0;
  let minPauseFloor = 999;

  for (let p = 0; p + 1 < validPhrases.length; p++) {
    const prevEnd = validPhrases[p][1];
    const nextStart = validPhrases[p + 1][0];
    const gapSec = (nextStart - prevEnd - 1) * dtFrame;
    if (gapSec < 0.145 || gapSec > 1.1) continue;

    // Trim 20 ms boundary margins to inspect the true pause interior
    const sSamp = Math.min(norm.length - 1, Math.max(0, Math.round((frames[prevEnd].timeSec + 0.022) * sampleRate)));
    const eSamp = Math.min(norm.length, Math.max(sSamp + 1, Math.round((frames[nextStart].timeSec - 0.022) * sampleRate)));
    if (eSamp - sSamp < Math.round(0.06 * sampleRate)) continue;

    let sq = 0;
    for (let n = sSamp; n < eSamp; n++) sq += norm[n] * norm[n];
    const pRms = Math.sqrt(sq / Math.max(1, eSamp - sSamp));
    const relDb = 20 * Math.log10((pRms + 1e-9) / Math.max(1e-5, maxRms));
    pauseFloors.push(relDb);
    if (relDb < minPauseFloor) {
      minPauseFloor = relDb;
      pauseWorstTimeSec = roundTo(0.5 * (frames[prevEnd].timeSec + frames[nextStart].timeSec), 3);
    }
    if (relDb <= -66) deadPauseCount++;

    // Pre-pause 90%->10% release fall time over final 160 ms of preceding phrase
    const tailStart = Math.max(validPhrases[p][0], prevEnd - Math.round(0.16 / dtFrame));
    let pkTail = 0;
    let pkIdx = tailStart;
    for (let i = tailStart; i <= prevEnd; i++) {
      if (frames[i].rms > pkTail) {
        pkTail = frames[i].rms;
        pkIdx = i;
      }
    }
    if (pkTail > 1e-4) {
      let i90 = pkIdx;
      while (i90 < prevEnd && frames[i90].rms >= 0.9 * pkTail) i90++;
      let i15 = prevEnd + 1;
      for (let i = i90; i <= Math.min(frames.length - 1, prevEnd + 3); i++) {
        if (frames[i].rms <= 0.15 * pkTail) {
          i15 = i;
          break;
        }
      }
      fallTimesMs.push(Math.max(5, (i15 - i90) * dtFrame * 1000));
    }
  }

  pauseFloors.sort((a, b) => a - b);
  fallTimesMs.sort((a, b) => a - b);

  return {
    lpcF2JerkP85Bark,
    lpcF2JerkMedBark,
    lpcGlideWarpCount: warpCount,
    lpcVoicedFrameCount,
    lpcWorstTimeSec: roundTo(lpcWorstTimeSec, 3),
    moraNpvi,
    moraIoiCv,
    phraseFinalStretchRatio,
    moraIntervalCount: allIois.length,
    moraWorstTimeSec: roundTo(moraWorstTimeSec, 3),
    pauseFloorRelDb: pauseFloors.length > 0 ? roundTo(percentileSorted(pauseFloors, 0.5), 2) : -38,
    prePauseFallMedMs: fallTimesMs.length > 0 ? roundTo(percentileSorted(fallTimesMs, 0.5), 1) : 48,
    interiorPauseCount: pauseFloors.length,
    deadPauseCount,
    pauseWorstTimeSec,
  };
}

export function computePeacockProfile(features, soundKindInfo = null) {
  const feat = features && typeof features === "object" ? features : null;
  const activeFrames = feat ? finite(feat.activeFrameCount, 0) : 0;
  const peak = feat ? finite(feat.peak, 0) : 0;
  if (!feat || activeFrames <= 0 || peak < 1e-4 || soundKindInfo?.soundKind === "silent") {
    return { silk: 0, intimacy: 0, dandy: 0, fragile: 0, alive: 0, dominantFeather: "silent" };
  }

  const mpsRatio = finite(feat.mpsRoughToSpeechRatio, 1.0);
  const top1 = finite(feat.meanTop1PeakShare, 0.5);
  const hfKurt = finite(feat.hfBandWaveKurt, 3.0);
  const prox = finite(feat.proximityBoomRatio, 0.5);
  const pauseCv = finite(feat.pauseDurCv, 0.5);
  const mpsRough = finite(feat.mpsRoughness30_150, 0.05);
  const medF0 = finite(feat.medianF0, 210);
  const bodyDb = finite(feat.bodyBand80_200Db, -55);
  const air = finite(feat.highAirRatio, 0);
  const voiced = finite(feat.voicedRatio, 0);
  const rmsCv = finite(feat.activeRmsCv, 0.3);
  const resp = finite(feat.respiratoryScore, 0);
  const dir = finite(feat.directnessScore, 0);
  const san = finite(feat.sanitizationScore, 0);

  const silk = roundTo(
    clamp01(
      0.50 * clamp01(1 - (mpsRatio - 0.08) / 1.1) +
        0.30 * clamp01((top1 - 0.5) / 0.3) +
        0.20 * clamp01(1 - Math.max(0, hfKurt - 3.0) / 1.2)
    ),
    4
  );
  const intimacy = roundTo(
    clamp01(
      0.45 * clamp01((prox - 0.45) / 0.4) +
        0.35 * clamp01((pauseCv - 0.4) / 1.2) +
        0.20 * clamp01(1 - mpsRough / 0.12)
    ),
    4
  );
  const dandy = roundTo(
    clamp01(
      0.55 * clamp01((210 - (medF0 > 0 ? medF0 : 210)) / 100) +
        0.45 * clamp01((bodyDb + 55) / 28)
    ),
    4
  );
  const fragile = roundTo(
    clamp01(
      0.45 * clamp01(air / 0.2) +
        0.30 * clamp01(1 - voiced) +
        0.25 * clamp01((rmsCv - 0.25) / 0.5)
    ),
    4
  );
  const alive = roundTo(
    clamp01(0.50 * Math.sqrt(Math.max(0, resp * dir)) + 0.50 * (1 - san)),
    4
  );

  const entries = [
    ["silk", silk],
    ["intimacy", intimacy],
    ["dandy", dandy],
    ["fragile", fragile],
    ["alive", alive],
  ];
  entries.sort((a, b) => b[1] - a[1]);

  return {
    silk,
    intimacy,
    dandy,
    fragile,
    alive,
    dominantFeather: entries[0][0],
  };
}

