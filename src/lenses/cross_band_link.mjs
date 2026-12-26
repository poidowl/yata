/**
 * src/lenses/cross_band_link.mjs — Zero-FFT Cross-Band Envelope Coherence ("Link 01")
 *
 * Harvested from poidowl/TTS-LABO & poidowl/genesis (zero-dependency pure JS).
 * Non-veto diagnostic lens: Linkwitz-Riley LR4 (-24 dB/oct) crossover at 3 kHz +
 * cosine similarity of 10 ms dB-envelope first differences (dLow[t] vs dHigh[t]).
 */

export function splitCrossBandLr4(samples, sampleRate, splitHz = 3000.0) {
  const sr = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 48000;
  const n = samples?.length ?? 0;
  const lo = new Float32Array(n);
  const hi = new Float32Array(n);
  if (!n) return { lo, hi };

  const fc = Math.max(200.0, Math.min(splitHz, 0.44 * sr));
  const w0 = (2.0 * Math.PI * fc) / sr;
  const cosW = Math.cos(w0);
  const sinW = Math.sin(w0);
  const alpha = sinW / (2.0 * Math.SQRT1_2);
  const invA0 = 1.0 / (1.0 + alpha);

  const lpB0 = (1.0 - cosW) * 0.5 * invA0;
  const lpB1 = (1.0 - cosW) * invA0;
  const hpB0 = (1.0 + cosW) * 0.5 * invA0;
  const hpB1 = -(1.0 + cosW) * invA0;
  const a1 = -2.0 * cosW * invA0;
  const a2 = (1.0 - alpha) * invA0;

  let lx1 = 0, lx2 = 0, ly1 = 0, ly2 = 0;
  let l2x1 = 0, l2x2 = 0, l2y1 = 0, l2y2 = 0;
  let hx1 = 0, hx2 = 0, hy1 = 0, hy2 = 0;
  let h2x1 = 0, h2x2 = 0, h2y1 = 0, h2y2 = 0;

  for (let i = 0; i < n; i++) {
    const raw = samples[i];
    const x = Number.isFinite(raw) ? raw : 0;

    const uL = lpB0 * x + lpB1 * lx1 + lpB0 * lx2 - a1 * ly1 - a2 * ly2;
    lx2 = lx1; lx1 = x; ly2 = ly1; ly1 = uL;
    const yL = lpB0 * uL + lpB1 * l2x1 + lpB0 * l2x2 - a1 * l2y1 - a2 * l2y2;
    l2x2 = l2x1; l2x1 = uL; l2y2 = l2y1; l2y1 = yL;
    lo[i] = yL;

    const uH = hpB0 * x + hpB1 * hx1 + hpB0 * hx2 - a1 * hy1 - a2 * hy2;
    hx2 = hx1; hx1 = x; hy2 = hy1; hy1 = uH;
    const yH = hpB0 * uH + hpB1 * h2x1 + hpB0 * h2x2 - a1 * h2y1 - a2 * h2y2;
    h2x2 = h2x1; h2x1 = uH; h2y2 = h2y1; h2y1 = yH;
    hi[i] = yH;
  }

  return { lo, hi };
}

export function measureCrossBandLink1D(samples, sampleRate, opts = {}) {
  const sr = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 48000;
  const splitHz = opts.splitHz ?? 3000.0;
  const frameMs = opts.frameMs ?? 10.0;
  const minCosine = opts.minCosine ?? 0.342;
  const frameLen = Math.max(16, Math.round((sr * frameMs) / 1000.0));
  const nFrames = samples ? Math.floor(samples.length / frameLen) : 0;

  if (nFrames < 8) {
    return {
      splitHz,
      frameMs,
      activeFrames: 0,
      diffCosine: 0,
      balanceMadDb: 0,
      status: "INSUFFICIENT_VOICING",
    };
  }

  const { lo, hi } = splitCrossBandLr4(samples, sr, splitHz);
  const loDb = new Float64Array(nFrames);
  const hiDb = new Float64Array(nFrames);
  const totDb = new Float64Array(nFrames);
  const EPS = 1e-12;
  let peakDb = -120.0;

  for (let f = 0; f < nFrames; f++) {
    const base = f * frameLen;
    let sumTot = 0.0, sumLo = 0.0, sumHi = 0.0;
    for (let i = 0; i < frameLen; i++) {
      const raw = samples[base + i];
      const x = Number.isFinite(raw) ? raw : 0;
      const l = lo[base + i];
      const h = hi[base + i];
      sumTot += x * x;
      sumLo += l * l;
      sumHi += h * h;
    }
    const dTot = 10.0 * Math.log10(sumTot / frameLen + EPS);
    totDb[f] = dTot;
    loDb[f] = 10.0 * Math.log10(sumLo / frameLen + EPS);
    hiDb[f] = 10.0 * Math.log10(sumHi / frameLen + EPS);
    if (dTot > peakDb) peakDb = dTot;
  }

  const gateDb = Math.max(-65.0, peakDb - 35.0);
  let dot = 0.0, normLo = 0.0, normHi = 0.0, balSum = 0.0;
  let pairs = 0;

  for (let f = 1; f < nFrames; f++) {
    if (totDb[f] >= gateDb && totDb[f - 1] >= gateDb) {
      const dL = loDb[f] - loDb[f - 1];
      const dH = hiDb[f] - hiDb[f - 1];
      dot += dL * dH;
      normLo += dL * dL;
      normHi += dH * dH;
      balSum += Math.abs(dL - dH);
      pairs++;
    }
  }

  if (pairs < 5 || normLo < 1e-9 || normHi < 1e-9) {
    return {
      splitHz,
      frameMs,
      activeFrames: pairs,
      diffCosine: 0,
      balanceMadDb: 0,
      status: "INSUFFICIENT_VOICING",
    };
  }

  const cos = dot / Math.sqrt(normLo * normHi);
  const bal = balSum / pairs;

  return {
    splitHz,
    frameMs,
    activeFrames: pairs,
    diffCosine: Number(cos.toFixed(3)),
    balanceMadDb: Number(bal.toFixed(3)),
    status: cos >= minCosine ? "COHERENT" : "DESYNC_SUSPECT",
  };
}
