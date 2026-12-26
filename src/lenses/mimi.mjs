/**
 * src/lenses/mimi.mjs — MIMI 0.1 Short-Time >3 kHz Boundary Anomaly Ear
 *
 * Harvested from poidowl/TTS-LABO & poidowl/genesis (zero-dependency pure JS).
 * Non-veto diagnostic lens: never modifies Core-6 (F1-F6) verdicts.
 *
 *   1. Bilinear 5th-order Butterworth high-pass filter at min(3000 Hz, 0.42 * sr).
 *   2. 5 ms frame energy in dBFS.
 *   3. SOLO rule: flags 5 ms frames > -60 dBFS exceeding max(median(left 40ms), median(right 40ms))
 *      (with a 10 ms guard on each side) by > 15 dB.
 *   4. REF rule (optional): flags 5 ms frames > -60 dBFS exceeding aligned ref >3 kHz RMS by > 9 dB.
 *   5. Groups hits separated by <= 10 ms (index diff <= 3) and sorts descending by violationDb.
 */

function makeButterworth5Highpass3k(sr) {
  const fc = Math.min(3000.0, 0.42 * sr);
  const wc = Math.tan((Math.PI * fc) / sr);
  const wc2 = wc * wc;

  const g1 = 1.0 / (1.0 + wc);
  const s1 = {
    b0: g1,
    b1: -g1,
    a1: (wc - 1.0) * g1,
  };

  const makeSos = (damping) => {
    const a0 = 1.0 + damping * wc + wc2;
    const inv = 1.0 / a0;
    return {
      b0: inv,
      b1: -2.0 * inv,
      b2: inv,
      a1: 2.0 * (wc2 - 1.0) * inv,
      a2: (1.0 - damping * wc + wc2) * inv,
    };
  };

  return {
    s1,
    sos1: makeSos(0.6180339887498949),
    sos2: makeSos(1.618033988749895),
  };
}

function highpass5msDb(samples, sr) {
  const hop = Math.max(1, Math.round(0.005 * sr));
  const nFrames = Math.floor(samples.length / hop);
  if (nFrames < 1) return { db: new Float64Array(0), hop, ignoredSamples: samples.length };

  const { s1, sos1, sos2 } = makeButterworth5Highpass3k(sr);
  let x1_0 = 0.0, y1_0 = 0.0;
  let b1_x1 = 0.0, b1_x2 = 0.0, b1_y1 = 0.0, b1_y2 = 0.0;
  let b2_x1 = 0.0, b2_x2 = 0.0, b2_y1 = 0.0, b2_y2 = 0.0;

  const db = new Float64Array(nFrames);
  let idx = 0;
  for (let f = 0; f < nFrames; f++) {
    let sq = 0.0;
    for (let k = 0; k < hop; k++) {
      const raw = samples[idx++];
      const x = Number.isFinite(raw) ? raw : 0.0;
      const u1 = s1.b0 * x + s1.b1 * x1_0 - s1.a1 * y1_0;
      x1_0 = x;
      y1_0 = u1;

      const u2 = sos1.b0 * u1 + sos1.b1 * b1_x1 + sos1.b2 * b1_x2 - sos1.a1 * b1_y1 - sos1.a2 * b1_y2;
      b1_x2 = b1_x1; b1_x1 = u1;
      b1_y2 = b1_y1; b1_y1 = u2;

      const u3 = sos2.b0 * u2 + sos2.b1 * b2_x1 + sos2.b2 * b2_x2 - sos2.a1 * b2_y1 - sos2.a2 * b2_y2;
      b2_x2 = b2_x1; b2_x1 = u2;
      b2_y2 = b2_y1; b2_y1 = u3;

      sq += u3 * u3;
    }
    db[f] = 10.0 * Math.log10(sq / hop + 1e-12);
  }

  return { db, hop, ignoredSamples: samples.length - nFrames * hop };
}

function median8(arr, start) {
  const tmp = [
    arr[start], arr[start + 1], arr[start + 2], arr[start + 3],
    arr[start + 4], arr[start + 5], arr[start + 6], arr[start + 7],
  ].sort((a, b) => a - b);
  return 0.5 * (tmp[3] + tmp[4]);
}

function groupEvents(margin, db, baseline) {
  const hits = [];
  for (let i = 0; i < margin.length; i++) {
    if (margin[i] > 0.0) hits.push(i);
  }
  if (!hits.length) return [];

  const events = [];
  let gStart = 0;
  for (let k = 1; k <= hits.length; k++) {
    if (k === hits.length || hits[k] - hits[k - 1] > 3) {
      let bestIdx = hits[gStart];
      let bestMargin = margin[bestIdx];
      for (let m = gStart + 1; m < k; m++) {
        const idx = hits[m];
        if (margin[idx] > bestMargin) {
          bestMargin = margin[idx];
          bestIdx = idx;
        }
      }
      events.push({
        startMs: hits[gStart] * 5,
        endMs: (hits[k - 1] + 1) * 5,
        peakMs: bestIdx * 5,
        highDbfs: Number(db[bestIdx].toFixed(2)),
        baselineDbfs: Number(baseline[bestIdx].toFixed(2)),
        violationDb: Number(margin[bestIdx].toFixed(2)),
      });
      gStart = k;
    }
  }
  events.sort((a, b) => b.violationDb - a.violationDb);
  return events;
}

export function evaluateMimi01(samples, sampleRate = 48000, refSamples = null) {
  const sr = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 48000;
  const len = samples?.length ?? 0;
  if (!samples || len < Math.max(1, Math.round(0.005 * sr))) {
    return {
      version: "MIMI-0.1-JS",
      sampleRate: sr,
      samples: len,
      ignoredSamples: len,
      rules: {
        SOLO: { evaluatedFrames: 0, status: "NO_DATA", count: 0, maxViolationDb: 0, events: [] },
      },
    };
  }

  const { db, ignoredSamples } = highpass5msDb(samples, sr);
  const n = db.length;
  const context = new Float64Array(n);
  if (n >= 21) {
    for (let i = 10; i < n - 10; i++) {
      const medL = median8(db, i - 10);
      const medR = median8(db, i + 3);
      context[i] = Math.max(medL, medR);
    }
  }

  const evalRule = (base, threshold, offset) => {
    const margin = new Float64Array(n);
    margin.fill(-Infinity);
    for (let i = offset; i < n - offset; i++) {
      margin[i] = Math.min(db[i] + 60.0, db[i] - base[i] - threshold);
    }
    const events = groupEvents(margin, db, base);
    const evaluatedFrames = Math.max(0, n - 2 * offset);
    return {
      evaluatedFrames,
      status: events.length > 0 ? "REVIEW" : evaluatedFrames > 0 ? "PASS" : "NO_DATA",
      count: events.length,
      maxViolationDb: events.length > 0 ? events[0].violationDb : 0,
      events,
    };
  };

  const rules = {
    SOLO: evalRule(context, 15.0, 10),
  };

  if (refSamples && refSamples.length === len) {
    const refHp = highpass5msDb(refSamples, sr);
    rules.REF = evalRule(refHp.db, 9.0, 0);
  }

  return {
    version: "MIMI-0.1-JS",
    sampleRate: sr,
    samples: len,
    ignoredSamples,
    rules,
  };
}
