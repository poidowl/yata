/**
 * src/lenses/resample.mjs — Pure-JS anti-aliased mono resampler for physical lenses.
 * Zero external dependencies. ES Module.
 */

export function resampleMono(samples, srFrom, srTo) {
  if (!samples || !samples.length || !(srFrom > 0) || !(srTo > 0)) {
    return new Float32Array(0);
  }
  const nIn = samples.length;
  if (srFrom === srTo) {
    const out = new Float32Array(nIn);
    for (let i = 0; i < nIn; i++) {
      const v = samples[i];
      out[i] = Number.isFinite(v) ? v : 0;
    }
    return out;
  }

  const ratio = srFrom / srTo;
  const outLen = Math.max(1, Math.round(nIn / ratio));
  const out = new Float32Array(outLen);

  if (ratio > 1.05) {
    const half = Math.max(1, Math.ceil(ratio * 0.5));
    for (let i = 0; i < outLen; i++) {
      const center = i * ratio;
      const a = Math.max(0, Math.floor(center - half));
      const b = Math.min(nIn - 1, Math.ceil(center + half));
      let s = 0;
      let wSum = 0;
      for (let k = a; k <= b; k++) {
        const v = samples[k];
        const x = Number.isFinite(v) ? v : 0;
        const w = Math.max(0, 1 - Math.abs(k - center) / (half + 0.5));
        s += x * w;
        wSum += w;
      }
      const fallback = samples[Math.min(nIn - 1, Math.max(0, Math.round(center)))];
      out[i] = wSum > 0 ? s / wSum : (Number.isFinite(fallback) ? fallback : 0);
    }
    return out;
  }

  for (let i = 0; i < outLen; i++) {
    const p = i * ratio;
    const i0 = Math.min(nIn - 1, p | 0);
    const i1 = Math.min(nIn - 1, i0 + 1);
    const f = p - i0;
    const v0 = Number.isFinite(samples[i0]) ? samples[i0] : 0;
    const v1 = Number.isFinite(samples[i1]) ? samples[i1] : 0;
    out[i] = v0 * (1 - f) + v1 * f;
  }
  return out;
}
