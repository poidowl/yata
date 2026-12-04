import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ORIGINAL_6_FALSIFIERS,
  DEFAULT_FALSIFIERS,
  createFalsifiers,
} from "../src/falsifiers/index.mjs";
import {
  analyzeSamples,
  compareReports,
  formatForLLM,
  formatCompareForLLM,
} from "../src/report.mjs";

const SR = 24000;

function mulberry32(seed = 2026) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function smoothEnv(t, dur, atk = 0.07, rel = 0.16) {
  let e = 1;
  if (t < atk && atk > 0) e *= 0.5 - 0.5 * Math.cos((Math.PI * t) / atk);
  const rem = dur - t;
  if (rem < rel && rel > 0) e *= 0.5 - 0.5 * Math.cos((Math.PI * Math.max(0, rem)) / rel);
  return e;
}

/**
 * Clean pleasant warm voice-like tone (organic pitch arc, warm harmonics, gentle breath, soft tail).
 */
function genWarmVoice(dur = 0.65, seed = 101) {
  const n = Math.round(SR * dur);
  const out = new Float32Array(n);
  const rand = mulberry32(seed);
  let phase = 0;
  let breath = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const u = t / dur;
    const env = smoothEnv(t, dur, 0.08, 0.17);
    const f0 = 325 + 38 * Math.sin(Math.PI * u) - 16 * u + 1.8 * Math.sin(2 * Math.PI * 1.9 * t);
    phase += (2 * Math.PI * f0) / SR;
    // Slight harmonic evolution coupled with env so timbre breathes naturally
    const h2 = 0.28 + 0.08 * env;
    const h3 = 0.11 + 0.04 * env;
    const h4 = 0.045 * env;
    const sig =
      0.62 * Math.sin(phase) +
      h2 * Math.sin(2 * phase + 0.1) +
      h3 * Math.sin(3 * phase + 0.2) +
      h4 * Math.sin(4 * phase + 0.3);
    breath = 0.9 * breath + 0.1 * (rand() * 2 - 1);
    out[i] = 0.42 * env * (sig + 0.018 * breath);
  }
  return out;
}

/**
 * Gentle sasayaki (breathy whisper-like) positive control: soft voiced core + warm breathy air.
 */
function genSasayakiWhisper(dur = 0.65, seed = 202) {
  const n = Math.round(SR * dur);
  const out = new Float32Array(n);
  const rand = mulberry32(seed);
  let phase = 0;
  let lp1 = 0;
  let lp2 = 0;
  let bp = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const u = t / dur;
    const env = smoothEnv(t, dur, 0.1, 0.18);
    const f0 = 310 + 30 * Math.sin(Math.PI * u) - 15 * u;
    phase += (2 * Math.PI * f0) / SR;
    // Gentle fundamental + warm 2nd harmonic
    const voice = 0.58 * Math.sin(phase) + 0.22 * Math.sin(2 * phase + 0.2) + 0.08 * Math.sin(3 * phase);
    // Soft band-shaped breathiness (mid-high broadband noise, NOT harmonic strain)
    const w = rand() * 2 - 1;
    lp1 = 0.72 * lp1 + 0.28 * w;
    lp2 = 0.94 * lp2 + 0.06 * w;
    bp = lp1 - lp2;
    out[i] = 0.36 * env * (0.75 * voice + 0.35 * bp);
  }
  return out;
}

/**
 * Clean warm UI chime / celesta bell (2-note gentle chime with warm lasting overtones).
 */
function genWarmChime(dur = 0.7, seed = 303) {
  const n = Math.round(SR * dur);
  const out = new Float32Array(n);
  const rand = mulberry32(seed);
  let phase = 0;
  let breath = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const u = t / dur;
    const env = smoothEnv(t, dur, 0.06, 0.22) * (0.45 + 0.55 * Math.exp(-1.8 * t));
    // Smooth two-tone chime glide (C5 -> E5) with gentle organic warmth
    const blend = 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, Math.max(0, (u - 0.15) / 0.55)));
    const f0 = 440 + 110 * blend + 2.5 * Math.sin(2 * Math.PI * 2.1 * t);
    phase += (2 * Math.PI * f0) / SR;
    const h2 = 0.34 + 0.08 * env;
    const h3 = 0.16 + 0.05 * env;
    const h4 = 0.07 * env;
    breath = 0.9 * breath + 0.1 * (rand() * 2 - 1);
    out[i] =
      0.42 *
      env *
      (0.58 * Math.sin(phase) +
        h2 * Math.sin(2 * phase + 0.1) +
        h3 * Math.sin(3 * phase + 0.2) +
        h4 * Math.sin(4 * phase + 0.3) +
        0.014 * breath);
  }
  return out;
}

function getFalsifierResult(report, id) {
  const found = report.falsifiers.find((f) => f.id === id);
  assert.ok(found, `Missing falsifier result for ${id}`);
  return found;
}

describe("M2: 77-Axis Falsifier Registry & Report Engine", () => {
  it("exports ORIGINAL_6_FALSIFIERS (6) and DEFAULT_FALSIFIERS (77) in exact F1..F77 order with unique IDs", () => {
    assert.equal(ORIGINAL_6_FALSIFIERS.length, 6);
    assert.equal(DEFAULT_FALSIFIERS.length, 77);

    const expectedCoreIds = [
      "F1_HARSH_EDGE",
      "F2_PURE_ROBOT",
      "F3_PURE_NOISE",
      "F4_NO_COMMON_CAUSE",
      "F5_ABRUPT_TAIL",
      "F6_PHYSICAL_GLITCH",
    ];
    assert.deepEqual(
      ORIGINAL_6_FALSIFIERS.map((f) => f.id),
      expectedCoreIds
    );

    const seen = new Set();
    for (let i = 0; i < 77; i++) {
      const f = DEFAULT_FALSIFIERS[i];
      assert.ok(f.id.startsWith(`F${i + 1}_`), `Index ${i} expected F${i + 1}_*, got ${f.id}`);
      assert.equal(typeof f.domain, "string");
      assert.equal(typeof f.name, "string");
      assert.equal(typeof f.detect, "function");
      assert.ok(!seen.has(f.id), `Duplicate falsifier ID: ${f.id}`);
      seen.add(f.id);
    }
  });

  it("clean pleasant positive controls survive 0/64 (warm voice, sasayaki whisper, warm chime, clean stereo)", () => {
    const positives = [
      { label: "warm_voice", samples: genWarmVoice(0.65, 101) },
      { label: "sasayaki_whisper", samples: genSasayakiWhisper(0.65, 202) },
      { label: "warm_chime", samples: genWarmChime(0.7, 303) },
    ];

    for (const item of positives) {
      const rep = analyzeSamples(item.samples, SR, { label: item.label, policy: "veto_all" });
      const triggered = rep.falsifiers.filter((f) => f.triggered);
      assert.equal(
        rep.verdict,
        "SURVIVED_KAWAII_CANDIDATE",
        `${item.label} should survive 0/77, but triggered: ${triggered
          .map((t) => `${t.id}(score=${t.score}, ${t.evidence})`)
          .join("; ")}`
      );
      assert.equal(rep.triggeredCount, 0);
      assert.equal(rep.totalFalsifiers, 77);
      for (const f of rep.falsifiers) {
        assert.ok(Number.isFinite(f.score) && f.score >= 0 && f.score <= 1, `${f.id} score invalid`);
      }
    }

    // Clean stereo (correlated L/R with slight natural width)
    const left = genWarmVoice(0.65, 101);
    const right = new Float32Array(left.length);
    for (let i = 0; i < left.length; i++) {
      right[i] = 0.94 * left[Math.max(0, i - 3)];
    }
    const mono = new Float32Array(left.length);
    for (let i = 0; i < left.length; i++) mono[i] = 0.5 * (left[i] + right[i]);
    const stereoRep = analyzeSamples(mono, SR, {
      label: "clean_stereo",
      policy: "veto_all",
      channels: [left, right],
    });
    assert.equal(stereoRep.verdict, "SURVIVED_KAWAII_CANDIDATE");
    assert.equal(getFalsifierResult(stereoRep, "F30_STEREO_PHASE_DISCOMFORT").triggered, false);
  });

  it("triggers Core F1..F6 on targeted synthetic signals", () => {
    // F1_HARSH_EDGE: instant sharp attack + high-freq buzz
    {
      const n = Math.round(SR * 0.5);
      const s = new Float32Array(n);
      for (let i = 2400; i < n; i++) {
        const t = i / SR;
        const env = i > n - 2400 ? (n - i) / 2400 : 1;
        s[i] = 0.5 * env * (Math.sin(2 * Math.PI * 300 * t) + 0.8 * Math.sin(2 * Math.PI * 4500 * t));
      }
      const rep = analyzeSamples(s, SR, { label: "ce_F1" });
      assert.equal(getFalsifierResult(rep, "F1_HARSH_EDGE").triggered, true);
    }

    // F2_PURE_ROBOT: perfectly rigid constant F0 and amplitude (zero jitter/shimmer)
    {
      const n = Math.round(SR * 0.6);
      const s = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        s[i] = 0.4 * (Math.sin(2 * Math.PI * 300 * t) + 0.3 * Math.sin(2 * Math.PI * 600 * t));
      }
      const rep = analyzeSamples(s, SR, { label: "ce_F2" });
      assert.equal(getFalsifierResult(rep, "F2_PURE_ROBOT").triggered, true);
    }

    // F3_PURE_NOISE: pure unstructured white noise
    {
      const rand = mulberry32(3);
      const n = Math.round(SR * 0.5);
      const s = new Float32Array(n);
      for (let i = 0; i < n; i++) s[i] = 0.4 * (rand() * 2 - 1);
      const rep = analyzeSamples(s, SR, { label: "ce_F3" });
      assert.equal(getFalsifierResult(rep, "F3_PURE_NOISE").triggered, true);
    }

    // F4_NO_COMMON_CAUSE: uncoupled constant amplitude vs sweeping pitch/HF
    {
      const dur = 0.8;
      const n = Math.round(SR * dur);
      const s = new Float32Array(n);
      let phase = 0;
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        const u = t / dur;
        const f0 = 300 + 80 * (u - 0.5);
        phase += (2 * Math.PI * f0) / SR;
        s[i] = 0.4 * (Math.sin(phase) + 0.25 * Math.sin(2 * phase));
      }
      const rep = analyzeSamples(s, SR, { label: "ce_F4" });
      assert.equal(getFalsifierResult(rep, "F4_NO_COMMON_CAUSE").triggered, true);
    }

    // F5_ABRUPT_TAIL: hard cut-off at end (zero release)
    {
      const n = Math.round(SR * 0.6);
      const s = new Float32Array(n);
      const cut = Math.round(SR * 0.45);
      for (let i = 0; i < cut; i++) {
        const t = i / SR;
        const atk = t < 0.08 ? t / 0.08 : 1;
        s[i] = 0.4 * atk * Math.sin(2 * Math.PI * 330 * t);
      }
      const rep = analyzeSamples(s, SR, { label: "ce_F5" });
      assert.equal(getFalsifierResult(rep, "F5_ABRUPT_TAIL").triggered, true);
    }

    // F6_PHYSICAL_GLITCH: full-scale clipping >= 0.995
    {
      const n = Math.round(SR * 0.5);
      const s = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        s[i] = Math.max(-1, Math.min(1, 3.0 * Math.sin(2 * Math.PI * 300 * t)));
      }
      const rep = analyzeSamples(s, SR, { label: "ce_F6" });
      assert.equal(getFalsifierResult(rep, "F6_PHYSICAL_GLITCH").triggered, true);
    }
  });

  it("triggers Waveform & Dynamics F7..F11 on targeted synthetic signals", () => {
    // F7_FLAT_TOP_CLIPPING: sub-full-scale hard clip scaled to 0.7 (slips past F6!)
    {
      const base = genWarmVoice(0.6, 7);
      const s = new Float32Array(base.length);
      for (let i = 0; i < base.length; i++) {
        s[i] = 0.7 * Math.max(-0.22, Math.min(0.22, base[i])) / 0.22;
      }
      const rep = analyzeSamples(s, SR, { label: "ce_F7" });
      assert.equal(getFalsifierResult(rep, "F7_FLAT_TOP_CLIPPING").triggered, true);
    }

    // F8_DC_OFFSET_BIAS: steady +0.30 DC bias
    {
      const base = genWarmVoice(0.6, 8);
      const s = new Float32Array(base.length);
      for (let i = 0; i < base.length; i++) s[i] = base[i] * 0.5 + 0.3;
      const rep = analyzeSamples(s, SR, { label: "ce_F8" });
      assert.equal(getFalsifierResult(rep, "F8_DC_OFFSET_BIAS").triggered, true);
    }

    // F9_MICRO_CLICK_DROPOUT: localized sample click + 15ms buffer dropout
    {
      const sClick = genWarmVoice(0.6, 9);
      const idx = Math.round(SR * 0.3);
      sClick[idx] = 0.8;
      sClick[idx + 1] = -0.75;
      const repClick = analyzeSamples(sClick, SR, { label: "ce_F9_click" });
      assert.equal(getFalsifierResult(repClick, "F9_MICRO_CLICK_DROPOUT").triggered, true);

      const sDrop = genWarmVoice(0.6, 99);
      const dStart = Math.round(SR * 0.28);
      const dEnd = Math.round(SR * 0.30); // 20ms zero dropout
      for (let i = dStart; i < dEnd; i++) sDrop[i] = 0;
      const repDrop = analyzeSamples(sDrop, SR, { label: "ce_F9_drop" });
      assert.equal(getFalsifierResult(repDrop, "F9_MICRO_CLICK_DROPOUT").triggered, true);
    }

    // F10_BRICKWALL_SUFFOCATION: hyper-compressed tanh loudness wall (low crest + flat active RMS)
    {
      const n = Math.round(SR * 0.7);
      const s = new Float32Array(n);
      let phase = 0;
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        const f0 = 320 + 25 * Math.sin(Math.PI * (t / 0.7));
        phase += (2 * Math.PI * f0) / SR;
        const raw = 6.0 * (Math.sin(phase) + 0.3 * Math.sin(2 * phase));
        s[i] = 0.65 * Math.tanh(raw);
      }
      const rep = analyzeSamples(s, SR, { label: "ce_F10" });
      assert.equal(getFalsifierResult(rep, "F10_BRICKWALL_SUFFOCATION").triggered, true);
    }

    // F11_PUMPING_TREMOLO: strong 7 Hz sinusoidal AM pumping
    {
      const base = genWarmVoice(0.8, 11);
      const s = new Float32Array(base.length);
      for (let i = 0; i < base.length; i++) {
        const t = i / SR;
        s[i] = base[i] * (0.55 + 0.45 * Math.sin(2 * Math.PI * 7 * t));
      }
      const rep = analyzeSamples(s, SR, { label: "ce_F11" });
      assert.equal(getFalsifierResult(rep, "F11_PUMPING_TREMOLO").triggered, true);
    }
  });

  it("triggers Spectral F12..F20, F31, F32 on targeted synthetic signals", () => {
    // F12_MENACING_LOW_REGISTER: deep 95 Hz booming register
    {
      const n = Math.round(SR * 0.65);
      const s = new Float32Array(n);
      let phase = 0;
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        const env = smoothEnv(t, 0.65, 0.08, 0.16);
        const f0 = 92 + 8 * Math.sin(Math.PI * (t / 0.65));
        phase += (2 * Math.PI * f0) / SR;
        s[i] = 0.5 * env * (0.7 * Math.sin(phase) + 0.25 * Math.sin(2 * phase) + 0.1 * Math.sin(3 * phase));
      }
      const rep = analyzeSamples(s, SR, { label: "ce_F12" });
      assert.equal(getFalsifierResult(rep, "F12_MENACING_LOW_REGISTER").triggered, true);
    }

    // F13_SUBBASS_RUMBLE: heavy 45 Hz sub-bass rumble added to warm tone
    {
      const base = genWarmVoice(0.65, 13);
      const s = new Float32Array(base.length);
      for (let i = 0; i < base.length; i++) {
        const t = i / SR;
        const env = smoothEnv(t, 0.65, 0.08, 0.16);
        s[i] = 0.5 * base[i] + 0.42 * env * Math.sin(2 * Math.PI * 45 * t);
      }
      const rep = analyzeSamples(s, SR, { label: "ce_F13" });
      assert.equal(getFalsifierResult(rep, "F13_SUBBASS_RUMBLE").triggered, true);
    }

    // F14_HELMHOLTZ_ROUGHNESS: closely-spaced beating partial cluster (35 Hz spacing)
    {
      const n = Math.round(SR * 0.65);
      const s = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        const env = smoothEnv(t, 0.65, 0.08, 0.16);
        const sig =
          Math.sin(2 * Math.PI * 500 * t) +
          Math.sin(2 * Math.PI * 535 * t) +
          Math.sin(2 * Math.PI * 570 * t) +
          Math.sin(2 * Math.PI * 605 * t) +
          0.7 * Math.sin(2 * Math.PI * 1000 * t) +
          0.7 * Math.sin(2 * Math.PI * 1055 * t);
        s[i] = 0.14 * env * sig;
      }
      const rep = analyzeSamples(s, SR, { label: "ce_F14" });
      assert.equal(getFalsifierResult(rep, "F14_HELMHOLTZ_ROUGHNESS").triggered, true);
    }

    // F15_PIERCING_WHISTLE: persistent narrowband 3900 Hz whistle
    {
      const base = genWarmVoice(0.65, 15);
      const s = new Float32Array(base.length);
      for (let i = 0; i < base.length; i++) {
        const t = i / SR;
        const env = smoothEnv(t, 0.65, 0.07, 0.15);
        s[i] = 0.5 * base[i] + 0.35 * env * Math.sin(2 * Math.PI * 3900 * t);
      }
      const rep = analyzeSamples(s, SR, { label: "ce_F15" });
      assert.equal(getFalsifierResult(rep, "F15_PIERCING_WHISTLE").triggered, true);
    }

    // F16_HARSH_SIBILANCE_FIZZ: strong 6-8 kHz sibilant hiss
    {
      const base = genWarmVoice(0.65, 16);
      const rand = mulberry32(1616);
      const s = new Float32Array(base.length);
      let prev = 0;
      for (let i = 0; i < base.length; i++) {
        const t = i / SR;
        const env = smoothEnv(t, 0.65, 0.07, 0.15);
        const w = rand() * 2 - 1;
        const hp = w - prev; // high-pass
        prev = w;
        const sib = hp * Math.sin(2 * Math.PI * 6800 * t);
        s[i] = 0.45 * base[i] + 0.55 * env * sib;
      }
      const rep = analyzeSamples(s, SR, { label: "ce_F16" });
      assert.equal(getFalsifierResult(rep, "F16_HARSH_SIBILANCE_FIZZ").triggered, true);
    }

    // F17_HOLLOW_METALLIC_COMB: 4.5ms delay comb filter applied to broadband/rich signal
    {
      const rand = mulberry32(17);
      const n = Math.round(SR * 0.7);
      const src = new Float32Array(n);
      let phase = 0;
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        const env = smoothEnv(t, 0.7, 0.07, 0.16);
        phase += (2 * Math.PI * (310 + 25 * Math.sin(Math.PI * (t / 0.7)))) / SR;
        let saw = 0;
        for (let h = 1; h <= 12; h++) saw += Math.sin(h * phase) / h;
        src[i] = 0.25 * env * (saw + 0.4 * (rand() * 2 - 1));
      }
      const delay = Math.round(SR * 0.0045);
      const s = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        s[i] = 0.6 * (src[i] + 0.85 * (i >= delay ? src[i - delay] : 0));
      }
      const rep = analyzeSamples(s, SR, { label: "ce_F17" });
      assert.equal(getFalsifierResult(rep, "F17_HOLLOW_METALLIC_COMB").triggered, true);
    }

    // F18_MUDDY_BOXINESS: congested multi-partial energy trapped in 280-600 Hz, zero presence
    {
      const n = Math.round(SR * 0.65);
      const s = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        const env = smoothEnv(t, 0.65, 0.08, 0.16);
        // Fundamental at 180 Hz, heavy muddy 2nd (360) and 3rd (540) harmonics
        const sig =
          0.25 * Math.sin(2 * Math.PI * 180 * t) +
          0.55 * Math.sin(2 * Math.PI * 360 * t) +
          0.50 * Math.sin(2 * Math.PI * 540 * t);
        s[i] = 0.35 * env * sig;
      }
      const rep = analyzeSamples(s, SR, { label: "ce_F18" });
      assert.equal(getFalsifierResult(rep, "F18_MUDDY_BOXINESS").triggered, true);
    }

    // F19_TELEPHONE_BANDLIMIT: all energy strictly inside 500-2800 Hz (no <300 Hz warmth, no >3.4 kHz air)
    {
      const n = Math.round(SR * 0.65);
      const s = new Float32Array(n);
      let phase = 0;
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        const env = smoothEnv(t, 0.65, 0.08, 0.16);
        const f0 = 260 + 25 * Math.sin(Math.PI * (t / 0.65));
        phase += (2 * Math.PI * f0) / SR;
        // Missing fundamental (cut by 300 Hz HPF) and missing >3.4 kHz (cut by LPF)
        const sig =
          0.45 * Math.sin(2 * phase) +
          0.45 * Math.sin(3 * phase) +
          0.38 * Math.sin(4 * phase) +
          0.32 * Math.sin(5 * phase) +
          0.25 * Math.sin(7 * phase);
        s[i] = 0.25 * env * sig;
      }
      const rep = analyzeSamples(s, SR, { label: "ce_F19" });
      assert.equal(getFalsifierResult(rep, "F19_TELEPHONE_BANDLIMIT").triggered, true);
    }

    // F20_STERILE_PURE_TONE: single pure sine wave beep
    {
      const n = Math.round(SR * 0.65);
      const s = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        const env = smoothEnv(t, 0.65, 0.08, 0.16);
        s[i] = 0.45 * env * Math.sin(2 * Math.PI * 660 * t);
      }
      const rep = analyzeSamples(s, SR, { label: "ce_F20" });
      assert.equal(getFalsifierResult(rep, "F20_STERILE_PURE_TONE").triggered, true);
    }

    // F31_PRESSED_STRAIN: voiced harmonic signal with strong 1.2-3 kHz strain overpowering <600 Hz
    {
      const n = Math.round(SR * 0.65);
      const s = new Float32Array(n);
      let phase = 0;
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        const env = smoothEnv(t, 0.65, 0.08, 0.16);
        const f0 = 280 + 20 * Math.sin(Math.PI * (t / 0.65));
        phase += (2 * Math.PI * f0) / SR;
        // Weak fundamental, strong upper harmonics in 1.1-2.8 kHz
        const sig =
          0.2 * Math.sin(phase) +
          0.55 * Math.sin(5 * phase) +
          0.55 * Math.sin(6 * phase) +
          0.45 * Math.sin(7 * phase) +
          0.35 * Math.sin(8 * phase);
        s[i] = 0.24 * env * sig;
      }
      const rep = analyzeSamples(s, SR, { label: "ce_F31" });
      assert.equal(getFalsifierResult(rep, "F31_PRESSED_STRAIN").triggered, true);
    }

    // F32_SPECTRAL_STASIS: frozen constant static spectrum across 0.7s
    {
      const n = Math.round(SR * 0.7);
      const s = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        const env = smoothEnv(t, 0.7, 0.08, 0.16);
        s[i] =
          0.4 *
          env *
          (0.6 * Math.sin(2 * Math.PI * 330 * t) +
            0.3 * Math.sin(2 * Math.PI * 660 * t) +
            0.15 * Math.sin(2 * Math.PI * 990 * t));
      }
      const rep = analyzeSamples(s, SR, { label: "ce_F32" });
      assert.equal(getFalsifierResult(rep, "F32_SPECTRAL_STASIS").triggered, true);
    }
  });

  it("triggers Prosody & Timing F21..F27 on targeted synthetic signals", () => {
    // F21_NOISY_HNR_SWAMP: voiced tone swamped in broadband static (slips past F3, caught by F21)
    {
      const base = genWarmVoice(0.65, 21);
      const rand = mulberry32(2121);
      const s = new Float32Array(base.length);
      for (let i = 0; i < base.length; i++) {
        const t = i / SR;
        const env = smoothEnv(t, 0.65, 0.08, 0.16);
        s[i] = 0.85 * base[i] + 0.17 * env * (rand() * 2 - 1);
      }
      const rep = analyzeSamples(s, SR, { label: "ce_F21" });
      assert.equal(getFalsifierResult(rep, "F21_NOISY_HNR_SWAMP").triggered, true);
    }

    // F22_MONOTONE_FLAT_PROSODY: >0.55s sustained flat monotone F0
    {
      const n = Math.round(SR * 0.75);
      const s = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        const env = smoothEnv(t, 0.75, 0.06, 0.12);
        s[i] = 0.45 * env * (0.65 * Math.sin(2 * Math.PI * 330 * t) + 0.25 * Math.sin(2 * Math.PI * 660 * t));
      }
      const rep = analyzeSamples(s, SR, { label: "ce_F22" });
      assert.equal(getFalsifierResult(rep, "F22_MONOTONE_FLAT_PROSODY").triggered, true);
    }

    // F23_ERRATIC_PITCH_WARBLE: random chaotic frame-to-frame pitch jumps
    {
      const n = Math.round(SR * 0.7);
      const s = new Float32Array(n);
      const rand = mulberry32(23);
      let phase = 0;
      let curF0 = 330;
      const stepSamples = Math.round(SR * 0.015);
      for (let i = 0; i < n; i++) {
        if (i % stepSamples === 0) {
          curF0 = 260 + rand() * 190;
        }
        const t = i / SR;
        const env = smoothEnv(t, 0.7, 0.06, 0.14);
        phase += (2 * Math.PI * curF0) / SR;
        s[i] = 0.42 * env * (0.65 * Math.sin(phase) + 0.25 * Math.sin(2 * phase));
      }
      const rep = analyzeSamples(s, SR, { label: "ce_F23" });
      assert.equal(getFalsifierResult(rep, "F23_ERRATIC_PITCH_WARBLE").triggered, true);
    }

    // F24_CALCULATED_PITCH_LFO: mechanical 6.5 Hz sinusoidal pitch LFO (±1.2 semitones)
    {
      const n = Math.round(SR * 0.8);
      const s = new Float32Array(n);
      let phase = 0;
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        const env = smoothEnv(t, 0.8, 0.07, 0.15);
        const f0 = 340 * Math.pow(2, (1.2 * Math.sin(2 * Math.PI * 6.5 * t)) / 12);
        phase += (2 * Math.PI * f0) / SR;
        s[i] = 0.42 * env * (0.65 * Math.sin(phase) + 0.25 * Math.sin(2 * phase));
      }
      const rep = analyzeSamples(s, SR, { label: "ce_F24" });
      assert.equal(getFalsifierResult(rep, "F24_CALCULATED_PITCH_LFO").triggered, true);
    }

    // F25_AUTOTUNE_STAIRCASE: flat quantized plateaus snapping instantaneously by 2-3 semitones
    {
      const n = Math.round(SR * 0.8);
      const s = new Float32Array(n);
      const notes = [300, 356.76, 400.45, 336.74]; // 0, +3, +5, +2 semitones
      let phase = 0;
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        const env = smoothEnv(t, 0.8, 0.06, 0.14);
        const noteIdx = Math.min(notes.length - 1, Math.floor((t / 0.8) * notes.length));
        phase += (2 * Math.PI * notes[noteIdx]) / SR;
        s[i] = 0.42 * env * (0.65 * Math.sin(phase) + 0.25 * Math.sin(2 * phase));
      }
      const rep = analyzeSamples(s, SR, { label: "ce_F25" });
      assert.equal(getFalsifierResult(rep, "F25_AUTOTUNE_STAIRCASE").triggered, true);
    }

    // F26_INTERNAL_REBOUND_SHOCK: deep mid-phrase valley followed by sudden harsh plosive rebound
    {
      const n = Math.round(SR * 0.7);
      const s = new Float32Array(n);
      let phase = 0;
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        let env = 0;
        let burst = 0;
        if (t < 0.22) {
          env = Math.sin((Math.PI * t) / 0.22);
        } else if (t >= 0.3 && t < 0.65) {
          env = t < 0.32 ? 1.5 : t > 0.55 ? (0.65 - t) / 0.1 : 0.85;
          if (t < 0.325) burst = 0.8 * Math.sin(2 * Math.PI * 5200 * t);
        }
        phase += (2 * Math.PI * 330) / SR;
        s[i] = 0.38 * env * (0.55 * Math.sin(phase) + 0.25 * Math.sin(2 * phase) + burst);
      }
      const rep = analyzeSamples(s, SR, { label: "ce_F26" });
      assert.equal(getFalsifierResult(rep, "F26_INTERNAL_REBOUND_SHOCK").triggered, true);
    }

    // F27_METRONOMIC_CADENCE: 6 perfectly evenly spaced pulses (150ms IOI)
    {
      const n = Math.round(SR * 1.1);
      const s = new Float32Array(n);
      for (let p = 0; p < 6; p++) {
        const startSec = 0.08 + p * 0.15;
        const startIdx = Math.round(startSec * SR);
        const pulseLen = Math.round(0.09 * SR);
        for (let j = 0; j < pulseLen && startIdx + j < n; j++) {
          const lt = j / SR;
          const env = smoothEnv(lt, 0.09, 0.015, 0.05);
          s[startIdx + j] += 0.42 * env * (Math.sin(2 * Math.PI * 350 * lt) + 0.3 * Math.sin(2 * Math.PI * 700 * lt));
        }
      }
      const rep = analyzeSamples(s, SR, { label: "ce_F27" });
      assert.equal(getFalsifierResult(rep, "F27_METRONOMIC_CADENCE").triggered, true);
    }
  });

  it("triggers Environment, Digital & Spatial F28..F30 and enforces mono no-op on F30", () => {
    // F28_MAINS_HUM_DRONE: persistent 60/120/180 Hz electrical hum
    {
      const base = genWarmVoice(0.8, 28);
      const s = new Float32Array(base.length);
      for (let i = 0; i < base.length; i++) {
        const t = i / SR;
        const hum =
          0.22 * Math.sin(2 * Math.PI * 60 * t) +
          0.1 * Math.sin(2 * Math.PI * 120 * t) +
          0.06 * Math.sin(2 * Math.PI * 180 * t);
        s[i] = 0.55 * base[i] + hum;
      }
      const rep = analyzeSamples(s, SR, { label: "ce_F28" });
      assert.equal(getFalsifierResult(rep, "F28_MAINS_HUM_DRONE").triggered, true);
    }

    // F29_BITCRUSH_ALIASING: 4-bit quantization (16 discrete levels)
    {
      const base = genWarmVoice(0.65, 29);
      const s = new Float32Array(base.length);
      for (let i = 0; i < base.length; i++) {
        s[i] = Math.round(base[i] * 12) / 12;
      }
      const rep = analyzeSamples(s, SR, { label: "ce_F29" });
      assert.equal(getFalsifierResult(rep, "F29_BITCRUSH_ALIASING").triggered, true);
    }

    // F30_STEREO_PHASE_DISCOMFORT: mono no-op vs stereo phase inversion (R = -L) vs extreme imbalance
    {
      const left = genWarmVoice(0.6, 30);
      const monoRep = analyzeSamples(left, SR, { label: "mono_check" });
      const f30Mono = getFalsifierResult(monoRep, "F30_STEREO_PHASE_DISCOMFORT");
      assert.equal(f30Mono.triggered, false);
      assert.equal(f30Mono.score, 0);

      // Phase-inverted stereo (R = -L -> mono downmix is zero!)
      const rightInv = new Float32Array(left.length);
      const zeroMono = new Float32Array(left.length);
      for (let i = 0; i < left.length; i++) rightInv[i] = -left[i];
      const invRep = analyzeSamples(zeroMono, SR, { label: "stereo_inv", channels: [left, rightInv] });
      assert.equal(getFalsifierResult(invRep, "F30_STEREO_PHASE_DISCOMFORT").triggered, true);

      // Extreme L-R imbalance (L = full, R = 0.05*L)
      const rightQuiet = new Float32Array(left.length);
      const imbMono = new Float32Array(left.length);
      for (let i = 0; i < left.length; i++) {
        rightQuiet[i] = 0.05 * left[i];
        imbMono[i] = 0.5 * (left[i] + rightQuiet[i]);
      }
      const imbRep = analyzeSamples(imbMono, SR, { label: "stereo_imb", channels: [left, rightQuiet] });
      assert.equal(getFalsifierResult(imbRep, "F30_STEREO_PHASE_DISCOMFORT").triggered, true);
    }
  });

  it("handles silence and ultra-short clips with finite scores in [0, 1]", () => {
    const silence = new Float32Array(Math.round(SR * 0.4));
    const shortClip = new Float32Array(Math.round(SR * 0.015));
    for (let i = 0; i < shortClip.length; i++) {
      shortClip[i] = 0.3 * Math.sin(2 * Math.PI * 440 * (i / SR));
    }

    for (const [label, buf] of [
      ["silence", silence],
      ["short15ms", shortClip],
    ]) {
      const rep = analyzeSamples(buf, SR, { label });
      assert.equal(rep.totalFalsifiers, 77);
      for (const f of rep.falsifiers) {
        assert.ok(
          Number.isFinite(f.score) && f.score >= 0 && f.score <= 1,
          `${label}/${f.id} score invalid: ${f.score}`
        );
      }
    }
  });

  it("createFalsifiers applies numeric and object overrides without mutating DEFAULT_FALSIFIERS", () => {
    const base = genWarmVoice(0.6, 88);
    const dc = new Float32Array(base.length);
    for (let i = 0; i < base.length; i++) dc[i] = base[i] * 0.5 + 0.35;

    const before = analyzeSamples(dc, SR, { label: "before" });
    const f8Before = getFalsifierResult(before, "F8_DC_OFFSET_BIAS");
    assert.equal(f8Before.triggered, true);

    // Numeric threshold override
    const relaxedNum = createFalsifiers({ F8_DC_OFFSET_BIAS: 100 });
    assert.notEqual(relaxedNum, DEFAULT_FALSIFIERS);
    const repNum = analyzeSamples(dc, SR, { label: "relaxed_num", falsifiers: relaxedNum });
    const f8Num = getFalsifierResult(repNum, "F8_DC_OFFSET_BIAS");
    assert.equal(f8Num.triggered, false);
    assert.equal(f8Num.threshold, 100);

    // Object parameter override
    const relaxedObj = createFalsifiers({ F8_DC_OFFSET_BIAS: { dcOffset: 0.9, dcToRmsRatio: 50 } });
    const repObj = analyzeSamples(dc, SR, { label: "relaxed_obj", falsifiers: relaxedObj });
    assert.equal(getFalsifierResult(repObj, "F8_DC_OFFSET_BIAS").triggered, false);

    // Verify DEFAULT_FALSIFIERS untouched
    const after = analyzeSamples(dc, SR, { label: "after" });
    const f8After = getFalsifierResult(after, "F8_DC_OFFSET_BIAS");
    assert.equal(f8After.triggered, true);
    assert.equal(f8After.threshold, f8Before.threshold);
  });

  it("compareReports performs ID-safe lookup across reordered or mismatched falsifier sets", () => {
    const warm = genWarmVoice(0.6, 55);
    const dc = new Float32Array(warm.length);
    for (let i = 0; i < warm.length; i++) dc[i] = warm[i] * 0.5 + 0.35;

    const repCore = analyzeSamples(warm, SR, { label: "core6", falsifiers: ORIGINAL_6_FALSIFIERS });
    const repAll = analyzeSamples(dc, SR, {
      label: "all64_reversed",
      falsifiers: [...DEFAULT_FALSIFIERS].reverse(),
    });

    const cmp = compareReports(repCore, repAll);
    assert.equal(cmp.deltas.length, 77);

    const d1 = cmp.deltas.find((d) => d.id === "F1_HARSH_EDGE");
    assert.ok(d1 && d1.aScore !== null && d1.bScore !== null && d1.deltaBMinusA !== null);

    const d8 = cmp.deltas.find((d) => d.id === "F8_DC_OFFSET_BIAS");
    assert.ok(d8);
    assert.equal(d8.aScore, null);
    assert.equal(d8.bTriggered, true);
    assert.equal(d8.deltaBMinusA, null);
  });

  it("formatForLLM and formatCompareForLLM are token-efficient by default and support verbose mode", () => {
    const warm = genWarmVoice(0.6, 77);
    const dc = new Float32Array(warm.length);
    for (let i = 0; i < warm.length; i++) dc[i] = warm[i] * 0.5 + 0.35;

    const repClean = analyzeSamples(warm, SR, { label: "clean", includeProfile: true });
    assert.ok(repClean.profile && Array.isArray(repClean.profile.frames));

    const compactClean = formatForLLM(repClean);
    const verboseClean = formatForLLM(repClean, { verbose: true });
    assert.ok(compactClean.split("\n").length <= 10, `Compact clean too long: ${compactClean.split("\n").length}`);
    assert.ok(verboseClean.split("\n").length > 74, "Verbose dump should include all 77 falsifiers");

    const repBad = analyzeSamples(dc, SR, { label: "dc_bad" });
    const compactBad = formatForLLM(repBad);
    const verboseBad = formatForLLM(repBad, { verbose: true });
    assert.match(compactBad, /F8_DC_OFFSET_BIAS/);
    assert.ok(compactBad.split("\n").length < verboseBad.split("\n").length);

    const cmp = compareReports(repClean, repBad);
    const compactCmp = formatCompareForLLM(cmp);
    const verboseCmp = formatCompareForLLM(cmp, { verbose: true });
    assert.match(compactCmp, /F8_DC_OFFSET_BIAS/);
    assert.ok(compactCmp.split("\n").length < verboseCmp.split("\n").length);
  });

  it("v0.4 regression: F2_PURE_ROBOT catches zero-jitter steady 220 Hz saw/harmonic robot voice under both core_veto and veto_all", () => {
    const n = Math.round(SR * 0.6);
    const sawRobot = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      let s = 0;
      for (let h = 1; h <= 8; h++) s += Math.sin(2 * Math.PI * 220 * h * t) / h;
      sawRobot[i] = 0.35 * s;
    }

    for (const policy of ["core_veto", "veto_all"]) {
      const rep = analyzeSamples(sawRobot, SR, { label: `robot_220_saw_${policy}`, policy });
      const f2 = getFalsifierResult(rep, "F2_PURE_ROBOT");
      assert.equal(
        f2.triggered,
        true,
        `Expected F2_PURE_ROBOT to catch steady 220 Hz saw robot under ${policy} (evidence: ${f2.evidence}, score=${f2.score})`
      );
      assert.equal(rep.verdict, "REJECTED_UNKAWAII");
      assert.ok(f2.score >= 0.7, `Expected F2 score >= 0.7, got ${f2.score}`);
    }
  });

  it("v0.4 regression: F25_AUTOTUNE_STAIRCASE does NOT fire on unvoiced broadband hiss noise (while still catching ce_F25)", () => {
    // 1. Broadband unvoiced cat-hiss-like friction noise (high-passed white noise bursts + weak sporadic resonance)
    const nHiss = Math.round(SR * 1.2);
    const hiss = new Float32Array(nHiss);
    const rand = mulberry32(707);
    let prev = 0;
    for (let i = 0; i < nHiss; i++) {
      const t = i / SR;
      const env = smoothEnv(t, 1.2, 0.05, 0.12);
      const w = rand() * 2 - 1;
      const hp = w - 0.85 * prev;
      prev = w;
      hiss[i] = 0.35 * env * hp;
    }
    const hissRep = analyzeSamples(hiss, SR, { label: "broadband_hiss", policy: "veto_all" });
    const f25Hiss = getFalsifierResult(hissRep, "F25_AUTOTUNE_STAIRCASE");
    assert.equal(
      f25Hiss.triggered,
      false,
      `Unvoiced broadband hiss should NOT trigger F25_AUTOTUNE_STAIRCASE (evidence: ${f25Hiss.evidence})`
    );
    assert.equal(f25Hiss.score, 0);

    // 2. Hard-quantized voiced autotune staircase STILL triggers F25 cleanly
    const nAuto = Math.round(SR * 0.8);
    const autotune = new Float32Array(nAuto);
    const notes = [300, 356.76, 400.45, 336.74];
    let phase = 0;
    for (let i = 0; i < nAuto; i++) {
      const t = i / SR;
      const env = smoothEnv(t, 0.8, 0.06, 0.14);
      const noteIdx = Math.min(notes.length - 1, Math.floor((t / 0.8) * notes.length));
      phase += (2 * Math.PI * notes[noteIdx]) / SR;
      autotune[i] = 0.42 * env * (0.65 * Math.sin(phase) + 0.25 * Math.sin(2 * phase));
    }
    const autoRep = analyzeSamples(autotune, SR, { label: "ce_F25_check", policy: "veto_all" });
    const f25Auto = getFalsifierResult(autoRep, "F25_AUTOTUNE_STAIRCASE");
    assert.equal(
      f25Auto.triggered,
      true,
      `Voiced autotune staircase should still trigger F25_AUTOTUNE_STAIRCASE (evidence: ${f25Auto.evidence})`
    );
  });

  it("v0.8 regression: Core-6 ignores EOF-truncated excerpts (F5) and tonal high-pitch whistles (F3) while catching rough growl/hiss (F1)", () => {
    // 1. Continuous warm voice cut at EOF -> tailTruncatedAtEof === 1 -> F5 must NOT trigger
    const nCut = Math.round(SR * 0.8);
    const eofCut = new Float32Array(nCut);
    let ph = 0;
    for (let i = 0; i < nCut; i++) {
      const t = i / SR;
      const env = Math.min(1, t / 0.08); // still sounding at EOF!
      const f0 = 260 + 20 * Math.sin(2 * Math.PI * 1.5 * t);
      ph += (2 * Math.PI * f0) / SR;
      eofCut[i] = 0.45 * env * (0.7 * Math.sin(ph) + 0.25 * Math.sin(2 * ph));
    }
    const eofRep = analyzeSamples(eofCut, SR, { label: "eof_truncated_excerpt", policy: "core_veto" });
    assert.equal(eofRep.features.tailTruncatedAtEof, 1);
    assert.equal(getFalsifierResult(eofRep, "F5_ABRUPT_TAIL").triggered, false);

    // 2. High-pitched tonal bird-like whistle (3200 Hz, above 900 Hz F0 tracker) -> low flatness -> F3 must NOT trigger
    const nWhistle = Math.round(SR * 0.8);
    const whistle = new Float32Array(nWhistle);
    let phW = 0;
    for (let i = 0; i < nWhistle; i++) {
      const t = i / SR;
      const env = smoothEnv(t, 0.8, 0.08, 0.16);
      const freq = 3200 + 300 * Math.sin(2 * Math.PI * 3.0 * t);
      phW += (2 * Math.PI * freq) / SR;
      whistle[i] = 0.4 * env * Math.sin(phW);
    }
    const whistleRep = analyzeSamples(whistle, SR, { label: "tonal_bird_whistle", policy: "core_veto" });
    assert.ok(whistleRep.features.meanSpectralFlatness < 0.25);
    assert.equal(getFalsifierResult(whistleRep, "F3_PURE_NOISE").triggered, false);

    // 3. F1_HARSH_EDGE detects aperiodic rough growl and rough hiss cues via feature contract
    const f1 = DEFAULT_FALSIFIERS.find((x) => x.id === "F1_HARSH_EDGE");
    const growlRes = f1.detect({
      maxAttackSlope: 0.12,
      maxAttackTimeSec: 0.2,
      meanHfRatio: 0.03,
      voicedRatio: 0.40,
      meanVoicedHnrDb: 2.5,
      meanRoughness: 0.62,
      mpsRoughToSpeechRatio: 4.3,
      subBassRatio: 0.09,
    });
    assert.equal(growlRes.triggered, true);
    assert.match(growlRes.evidence, /roughGrowl/);

    const hissRes = f1.detect({
      maxAttackSlope: 0.33,
      maxAttackTimeSec: 0.4,
      meanHfRatio: 0.113,
      voicedRatio: 0.37,
      meanVoicedHnrDb: 12.0,
      meanRoughness: 0.51,
      mpsRoughToSpeechRatio: 0.64,
      subBassRatio: 0.60,
    });
    assert.equal(hissRes.triggered, true);
    assert.match(hissRes.evidence, /roughHiss/);

    // 4. Soft speech plosive (attackSlope=0.42, gentle hfRatio=0.13) must NOT trigger F1
    const plosiveRes = f1.detect({
      maxAttackSlope: 0.421,
      maxAttackTimeSec: 3.1,
      meanHfRatio: 0.136,
      voicedRatio: 0.78,
      meanVoicedHnrDb: 11.6,
      meanRoughness: 0.29,
      mpsRoughToSpeechRatio: 0.13,
      subBassRatio: 0.02,
    });
    assert.equal(plosiveRes.triggered, false);
  });

  it("v0.8 regression: F5 distinguishes unobservable EOF truncation (0ms pad) from observed abrupt cutoff (20ms/50ms pad) across tone, sawtooth, noise, and vibrato", () => {
    // 1. 220 Hz 0.5s tone with 0ms / 20ms / 50ms trailing silence
    const makePadded = (durSec, padMs, sampleFn) => {
      const nTone = Math.round(SR * durSec);
      const nPad = Math.round(SR * (padMs / 1000));
      const buf = new Float32Array(nTone + nPad);
      for (let i = 0; i < nTone; i++) buf[i] = sampleFn(i, i / SR);
      return buf;
    };

    const s0 = makePadded(0.5, 0, (_i, t) => 0.5 * Math.sin(2 * Math.PI * 220 * t));
    const rep0 = analyzeSamples(s0, SR, { label: "tone_0ms", policy: "core_veto" });
    const f5_0 = getFalsifierResult(rep0, "F5_ABRUPT_TAIL");
    assert.equal(f5_0.triggered, false);
    assert.equal(f5_0.observed, false);
    assert.equal(f5_0.observability, "unobservable");
    assert.equal(f5_0.score, 0);
    assert.match(formatForLLM(rep0), /UNOBSERVED \(1\): F5_ABRUPT_TAIL/);
    assert.match(formatForLLM(rep0, { verbose: true }), /\[UNOBSERVED\] F5_ABRUPT_TAIL/);

    for (const padMs of [20, 50]) {
      const sPad = makePadded(0.5, padMs, (_i, t) => 0.5 * Math.sin(2 * Math.PI * 220 * t));
      const repPad = analyzeSamples(sPad, SR, { label: `tone_${padMs}ms`, policy: "core_veto" });
      const f5Pad = getFalsifierResult(repPad, "F5_ABRUPT_TAIL");
      assert.equal(f5Pad.triggered, true, `Expected F5 triggered for ${padMs}ms pad`);
      assert.equal(f5Pad.observed, true);
      assert.equal(f5Pad.observability, "observed");
    }

    // 2. Sawtooth, broadband noise, and sine+vibrato abruptly cut with 50ms trailing silence MUST trigger F5
    const saw = makePadded(0.5, 50, (_i, t) => 0.4 * (2 * ((220 * t) % 1) - 1));
    const rand = mulberry32(999);
    const noise = makePadded(0.5, 50, () => 0.35 * (rand() * 2 - 1));
    let phVib = 0;
    const vib = makePadded(0.5, 50, (_i, t) => {
      phVib += (2 * Math.PI * (260 + 12 * Math.sin(2 * Math.PI * 5 * t))) / SR;
      return 0.45 * Math.sin(phVib);
    });
    for (const [name, sig] of [["sawtooth", saw], ["noise", noise], ["sine_vibrato", vib]]) {
      const r = analyzeSamples(sig, SR, { label: name, policy: "core_veto" });
      const f5 = getFalsifierResult(r, "F5_ABRUPT_TAIL");
      assert.equal(f5.triggered, true, `Expected F5 triggered on ${name} with 50ms trailing silence`);
      assert.equal(f5.observed, true);
    }
  });

  it("v0.9 Anti-Fog Mirror: F33 (remote belting), F34 (chipmunk shift), F35 (synthetic tube flatness), and F1 whisper-vs-hiss guard", () => {
    const f1 = DEFAULT_FALSIFIERS.find((x) => x.id === "F1_HARSH_EDGE");
    const f33 = DEFAULT_FALSIFIERS.find((x) => x.id === "F33_REMOTE_BELTING");
    const f34 = DEFAULT_FALSIFIERS.find((x) => x.id === "F34_CHIPMUNK_SHIFT");
    const f35 = DEFAULT_FALSIFIERS.find((x) => x.id === "F35_SYNTHETIC_TUBE_FLATNESS");

    // F1: Soft human whisper (speech-rhythmic 4-16Hz, low 30-150Hz roughness) passes, aggressive hiss fails
    const softWhisper = f1.detect({
      maxAttackSlope: 0.405,
      maxAttackTimeSec: 0.3,
      meanHfRatio: 0.511,
      voicedRatio: 0.29,
      meanRoughness: 0.86,
      activeMpsSpeech4_16: 0.171,
      activeMpsRoughness30_150: 0.018,
      clipRatio: 0,
      subBassRatio: 0.01,
    });
    assert.equal(softWhisper.triggered, false, `Soft human whisper should pass F1: ${softWhisper.evidence}`);
    assert.match(softWhisper.evidence, /softWhisperGuarded/);

    const catHiss = f1.detect({
      maxAttackSlope: 0.33,
      maxAttackTimeSec: 0.4,
      meanHfRatio: 0.113,
      voicedRatio: 0.37,
      meanRoughness: 0.51,
      activeMpsSpeech4_16: 0.046,
      activeMpsRoughness30_150: 0.029,
      clipRatio: 0,
      subBassRatio: 0.60,
    });
    assert.equal(catHiss.triggered, true, "Cat hiss must still trigger F1");

    // F33: Sustained dark airless belting fails; airy speech & short warm voice pass
    const beltRes = f33.detect({
      activeFrameCount: 250,
      voicedRatio: 0.85,
      voicedDurationSec: 2.8,
      longestContinuousSec: 2.9,
      meanHfRatio: 0.029,
      highAirRatio: 0.001,
      spectralCentroidHz: 1163,
    });
    assert.equal(beltRes.triggered, true);
    assert.ok(beltRes.score > 0.65);

    const airySpeech = f33.detect({
      activeFrameCount: 250,
      voicedRatio: 0.8,
      voicedDurationSec: 2.2,
      longestContinuousSec: 1.5,
      meanHfRatio: 0.078,
      highAirRatio: 0.068,
      spectralCentroidHz: 2440,
    });
    assert.equal(airySpeech.triggered, false);

    // F34: Chipmunk over-pitch + vanished chest warmth fails; high human female & bird chirp pass
    const chipRes = f34.detect({
      activeFrameCount: 200,
      voicedRatio: 0.9,
      medianF0: 525,
      lowWarmthRatio: 0.0,
      activeMpsSpeech4_16: 0.12,
    });
    assert.equal(chipRes.triggered, true);
    assert.ok(chipRes.score > 0.8);

    const highFemale = f34.detect({
      activeFrameCount: 200,
      voicedRatio: 0.85,
      medianF0: 418,
      lowWarmthRatio: 0.016,
      activeMpsSpeech4_16: 0.16,
    });
    assert.equal(highFemale.triggered, false);

    const birdChirp = f34.detect({
      activeFrameCount: 60,
      voicedRatio: 0.9,
      medianF0: 582,
      lowWarmthRatio: 0.0,
      activeMpsSpeech4_16: 0.0003,
    });
    assert.equal(birdChirp.triggered, false);

    // F35: Synthetic tube flatness fails; hand-written live-speech-like feature vector & clean marimba pass (not VOICEVOX-derived evidence)
    const synthTube = f35.detect({
      activeFrameCount: 250,
      voicedRatio: 0.85,
      durationSec: 3.2,
      jitter: 0.032,
      bodyBand80_200Db: -45.2,
      hf4500_7000Db: -18.9,
      hiBand2800_11000StdDb: 6.4,
      activeMpsSpeech4_16: 0.16,
    });
    assert.equal(synthTube.triggered, true);
    assert.ok(synthTube.score > 0.7);

    const liveSpeech = f35.detect({
      activeFrameCount: 250,
      voicedRatio: 0.8,
      durationSec: 3.2,
      jitter: 0.051,
      bodyBand80_200Db: -31.5,
      hf4500_7000Db: -24.2,
      hiBand2800_11000StdDb: 11.1,
      activeMpsSpeech4_16: 0.15,
    });
    assert.equal(liveSpeech.triggered, false);

    const marimba = f35.detect({
      activeFrameCount: 80,
      voicedRatio: 0.9,
      durationSec: 0.95,
      jitter: 0.003,
      bodyBand80_200Db: -45.8,
      hf4500_7000Db: -87.4,
      hiBand2800_11000StdDb: 2.3,
      activeMpsSpeech4_16: 0.0001,
    });
    assert.equal(marimba.triggered, false);

    // F36: Coarticulation seam (abrupt spectral-shape switching) fails on spliced seams, passes on a hand-written smooth feature vector
    const f36 = DEFAULT_FALSIFIERS.find((x) => x.id === "F36_COARTICULATION_SEAM");
    const seamRes = f36.detect({
      activeFrameCount: 250,
      voicedRatio: 0.85,
      durationSec: 3.1,
      hiToMidStdDb: 13.8,
      relMelFluxStdDb: 1.46,
      activeMpsSpeech4_16: 0.14,
    });
    assert.equal(seamRes.triggered, true);
    assert.ok(seamRes.score > 0.7);

    const smoothLive = f36.detect({
      activeFrameCount: 250,
      voicedRatio: 0.85,
      durationSec: 3.1,
      hiToMidStdDb: 10.5,
      relMelFluxStdDb: 0.88,
      activeMpsSpeech4_16: 0.15,
    });
    assert.equal(smoothLive.triggered, false);
    assert.equal(smoothLive.score, 0);

    // F37: Decoupled HF exciter (midHiCorr < 0) fails; coupled hand-written feature vector passes
    const f37 = DEFAULT_FALSIFIERS.find((x) => x.id === "F37_DECOUPLED_HF_EXCITER");
    assert.equal(
      f37.detect({ activeFrameCount: 200, voicedRatio: 0.8, durationSec: 3.0, midHiCorr: -0.22, activeMpsSpeech4_16: 0.14 }).triggered,
      true
    );
    assert.equal(
      f37.detect({ activeFrameCount: 200, voicedRatio: 0.8, durationSec: 3.0, midHiCorr: 0.45, activeMpsSpeech4_16: 0.14 }).triggered,
      false
    );

    // F38: Broad dull spectral skirt fails when specKurtMean is low with smeared HF; focused harmonics pass
    const f38 = DEFAULT_FALSIFIERS.find((x) => x.id === "F38_SPECTRUM_PEAK_DULLNESS");
    assert.equal(
      f38.detect({ activeFrameCount: 200, voicedRatio: 0.8, durationSec: 3.0, specKurtMean: 42, hf4500_7000Db: -19, activeMpsSpeech4_16: 0.14 }).triggered,
      true
    );
    assert.equal(
      f38.detect({ activeFrameCount: 200, voicedRatio: 0.8, durationSec: 3.0, specKurtMean: 240, hf4500_7000Db: -22, activeMpsSpeech4_16: 0.14 }).triggered,
      false
    );

    // F39: Rigid isochronous syllable cadence fails; elastic natural cadence passes
    const f39 = DEFAULT_FALSIFIERS.find((x) => x.id === "F39_RIGID_SYLLABLE_CADENCE");
    assert.equal(
      f39.detect({ activeFrameCount: 200, voicedRatio: 0.8, durationSec: 2.5, syllPeakCount: 10, syllIoiCv: 0.12, activeMpsSpeech4_16: 0.14 }).triggered,
      true
    );
    assert.equal(
      f39.detect({ activeFrameCount: 200, voicedRatio: 0.8, durationSec: 2.5, syllPeakCount: 10, syllIoiCv: 0.58, activeMpsSpeech4_16: 0.14 }).triggered,
      false
    );

    // F40: Symmetric spiky glottal pulse fails; warm asymmetric organic pulse passes
    const f40 = DEFAULT_FALSIFIERS.find((x) => x.id === "F40_SYMMETRIC_GLOTTAL_SPIKE");
    assert.equal(
      f40.detect({ activeFrameCount: 200, voicedRatio: 0.8, durationSec: 3.0, frameCrestMean: 3.15, waveSkewMean: 0.21, activeMpsSpeech4_16: 0.14 }).triggered,
      true
    );
    assert.equal(
      f40.detect({ activeFrameCount: 200, voicedRatio: 0.8, durationSec: 3.0, frameCrestMean: 2.55, waveSkewMean: 0.39, activeMpsSpeech4_16: 0.14 }).triggered,
      false
    );
  });

  it("v0.10 64-Axis Mirror: F41-F48 (dynamics), F49-F56 (acoustics/codec), F57-F64 (register/fatigue) detect targeted failures and stay silent on clean live speech", () => {
    const byId = (id) => DEFAULT_FALSIFIERS.find((x) => x.id === id);
    const cleanSpeech = {
      activeFrameCount: 220,
      voicedFrameCount: 180,
      voicedRatio: 0.8,
      durationSec: 3.0,
      activeMpsSpeech4_16: 0.15,
      meanSpectralFlatness: 0.04,
      meanTop1PeakShare: 0.2,
      presenceRatio: 0.25,
      onsetCount: 8,
      pauseCount: 3,
      syllPeakCount: 10,
      phraseEndCount: 4,
      breathlessWallRatio: 0.1,
      f0SlopeSemi: -0.1,
      syllPeakAmpCv: 0.42,
      internalUnvoicedRatio: 0.11,
      hnrStdDb: 5.8,
      mfccVelMean: 1.65,
      f0CurvP90Semi: 0.65,
      pauseDurCv: 0.45,
      onsetAttackCv: 0.55,
      lateReverbRatio: 0.08,
      preEchoRatio: 0.12,
      spectralHoleDepthDb: 6.0,
      midBandFluxJitter: 2.1,
      effectiveCutoffHz: 9200,
      noiseFloorPumping: 0.12,
      voicedCoreFlatness: 0.05,
      waveKurtMean: 4.5,
      tailDecayCv: 0.42,
      upperMfccStd: 1.15,
      proximityBoomRatio: 0.25,
      maxSibilantRunSec: 0.11,
      vocalFryRatio: 0.04,
      maxIntraRunF0JumpSemi: 2.1,
      stressTremorDepth: 0.06,
      earFatigueDensity: 0.12,
    };

    // Clean live speech must pass ALL F41..F64 with zero false positives
    for (let i = 40; i < 64; i++) {
      const fn = DEFAULT_FALSIFIERS[i];
      const res = fn.detect(cleanSpeech);
      assert.equal(res.triggered, false, `Clean live speech should pass ${fn.id}, got score=${res.score}`);
    }

    // Targeted failure triggers across all 3 new modules
    assert.equal(byId("F41_MONOTONE_DECLINATION").detect({ ...cleanSpeech, f0SlopeSemi: -1.45 }).triggered, true);
    assert.equal(byId("F42_FLAT_SYLLABLE_DYNAMICS").detect({ ...cleanSpeech, syllPeakAmpCv: 0.18 }).triggered, true);
    assert.equal(byId("F43_UNVOICED_CONSONANT_STARVATION").detect({ ...cleanSpeech, internalUnvoicedRatio: 0.01 }).triggered, true);
    assert.equal(byId("F44_FLAT_HNR_CONTRAST").detect({ ...cleanSpeech, hnrStdDb: 3.5 }).triggered, true);
    assert.equal(byId("F45_SLUGGISH_ARTICULATION").detect({ ...cleanSpeech, mfccVelMean: 1.05 }).triggered, true);
    assert.equal(byId("F46_PITCH_ACCENT_STIFFNESS").detect({ ...cleanSpeech, f0CurvP90Semi: 0.10 }).triggered, true);
    assert.equal(byId("F47_MECHANICAL_PAUSE_PACKING").detect({ ...cleanSpeech, pauseDurCv: 0.04 }).triggered, true);
    assert.equal(byId("F48_UNIFORM_ONSET_LOCK").detect({ ...cleanSpeech, onsetAttackCv: 0.15 }).triggered, true);

    assert.equal(byId("F49_EXCESSIVE_ROOM_REVERB_TAIL").detect({ ...cleanSpeech, lateReverbRatio: 0.55 }).triggered, true);
    assert.equal(byId("F50_PRE_ECHO_SMEAR").detect({ ...cleanSpeech, preEchoRatio: 0.60 }).triggered, true);
    assert.equal(byId("F51_SPECTRAL_BAND_HOLE").detect({ ...cleanSpeech, spectralHoleDepthDb: 28 }).triggered, true);
    assert.equal(byId("F52_HARMONIC_PHASE_CHORUS").detect({ ...cleanSpeech, midBandFluxJitter: 7.8 }).triggered, true);
    assert.equal(byId("F53_HIGH_FREQ_BANDWIDTH_CUTOFF").detect({ ...cleanSpeech, effectiveCutoffHz: 2800 }).triggered, true);
    assert.equal(byId("F54_COMPRESSOR_PUMPING").detect({ ...cleanSpeech, noiseFloorPumping: 0.80 }).triggered, true);
    assert.equal(byId("F55_INTERHARMONIC_BUZZ_FLOOR").detect({ ...cleanSpeech, voicedCoreFlatness: 0.36 }).triggered, true);
    assert.equal(byId("F56_PHASE_LOCKED_IMPULSE_BUZZ").detect({ ...cleanSpeech, waveKurtMean: 14.5 }).triggered, true);

    assert.equal(byId("F57_TAIL_DECAY_MONOTONY").detect({ ...cleanSpeech, tailDecayCv: 0.03 }).triggered, true);
    assert.equal(byId("F58_UPPER_FORMANT_FREEZE").detect({ ...cleanSpeech, upperMfccStd: 0.25 }).triggered, true);
    assert.equal(byId("F59_LOW_MID_PROXIMITY_BOOM").detect({ ...cleanSpeech, proximityBoomRatio: 0.78, presenceRatio: 0.04 }).triggered, true);
    assert.equal(byId("F60_SIBILANT_DURATION_STRETCH").detect({ ...cleanSpeech, maxSibilantRunSec: 0.36 }).triggered, true);
    assert.equal(byId("F61_CREAKY_VOCAL_FRY_DRAG").detect({ ...cleanSpeech, vocalFryRatio: 0.45 }).triggered, true);
    assert.equal(byId("F62_REGISTER_BREAK_JUMP").detect({ ...cleanSpeech, maxIntraRunF0JumpSemi: 11.0 }).triggered, true);
    assert.equal(byId("F63_MICRO_TREMOR_STRESS").detect({ ...cleanSpeech, stressTremorDepth: 0.42 }).triggered, true);
    assert.equal(byId("F64_EAR_CANAL_FATIGUE_INDEX").detect({ ...cleanSpeech, earFatigueDensity: 0.55 }).triggered, true);
    assert.equal(byId("F65_HF_PHASE_GRAININESS").detect({ ...cleanSpeech, hfBandWaveKurt: 3.12 }).triggered, false);
    assert.equal(byId("F65_HF_PHASE_GRAININESS").detect({ ...cleanSpeech, hfBandWaveKurt: 3.78 }).triggered, true);
  });
  it("v0.12.1: F65 uses ~21ms sampleRate-scaled window across 16k/24k/48k and marks low-F0 speech unobservable", () => {
    const synthVoice = (sr, f0, dispersed) => {
      const durSec = 1.2;
      const n = Math.round(sr * durSec);
      const out = new Float32Array(n);
      const maxH = Math.min(24, Math.floor((sr * 0.45) / f0));
      const phases = Array.from({ length: maxH + 1 }, (_, h) =>
        dispersed ? (Math.PI * h * h) / Math.max(1, maxH) : 0
      );
      for (let i = 0; i < n; i++) {
        const t = i / sr;
        const env = (0.65 + 0.35 * Math.sin(2 * Math.PI * 5 * t)) * Math.min(1, i / (0.04 * sr), (n - i) / (0.04 * sr));
        let v = 0;
        for (let h = 1; h <= maxH; h++) {
          const hz = h * f0;
          const amp = h === 1 ? 0.55 : hz >= 1200 && hz <= 4200 ? 0.22 / Math.sqrt(h) : 0.14 / h;
          v += amp * Math.cos(2 * Math.PI * hz * t + phases[h]);
        }
        out[i] = 0.25 * env * v;
      }
      return out;
    };

    for (const sr of [16000, 24000, 48000]) {
      const pulseRep = analyzeSamples(synthVoice(sr, 220, false), sr, { policy: "core_veto" });
      const f65Pulse = getFalsifierResult(pulseRep, "F65_HF_PHASE_GRAININESS");
      assert.ok(pulseRep.features.hfBandWaveKurtCount >= 4, `sr=${sr} count=${pulseRep.features.hfBandWaveKurtCount}`);
      assert.equal(f65Pulse.observed, true, `sr=${sr}`);
      assert.equal(f65Pulse.observability, "observed", `sr=${sr}`);
      assert.equal(f65Pulse.triggered, true, `sr=${sr} kurt=${pulseRep.features.hfBandWaveKurt}`);

      const dispRep = analyzeSamples(synthVoice(sr, 220, true), sr, { policy: "core_veto" });
      const f65Disp = getFalsifierResult(dispRep, "F65_HF_PHASE_GRAININESS");
      assert.ok(dispRep.features.hfBandWaveKurtCount >= 4, `sr=${sr} disp count`);
      assert.equal(f65Disp.observed, true, `sr=${sr} disp`);
      assert.equal(f65Disp.triggered, false, `sr=${sr} disp kurt=${dispRep.features.hfBandWaveKurt}`);
    }

    // Low-F0 voiced speech (<155 Hz): eligible speech metrics are satisfied, but 0 vowel-core windows -> observed:false
    const lowRep = analyzeSamples(synthVoice(24000, 110, false), 24000, { policy: "core_veto" });
    const f65Low = getFalsifierResult(lowRep, "F65_HF_PHASE_GRAININESS");
    assert.equal(lowRep.features.hfBandWaveKurtCount, 0);
    assert.equal(f65Low.observed, false);
    assert.equal(f65Low.observability, "unobservable");
    assert.equal(f65Low.triggered, false);
    assert.equal(f65Low.score, 0);
  });

  it("measurement axes: rise time, softest burst, nasal spike vs chop, resonance bands; F38 is not improvement", () => {
    const morae = (attackMs) => {
      const dur = 1.25;
      const n = Math.round(SR * dur);
      const s = new Float32Array(n);
      const starts = [0.06, 0.34, 0.62, 0.9];
      const clickAt = 0.62 + 0.02;
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        let env = 0;
        for (const st of starts) {
          const u = t - st;
          if (u < 0 || u >= 0.24) continue;
          const atk = attackMs / 1000;
          let e = u < atk ? u / atk : 1;
          const rem = 0.24 - u;
          if (rem < 0.07) e *= rem / 0.07;
          env = Math.max(env, 0.38 * e);
        }
        const cu = t - clickAt;
        if (cu >= 0 && cu < 0.003) env = Math.max(env, 0.95);
        s[i] = env * Math.sin(2 * Math.PI * 240 * t);
      }
      return s;
    };

    const fast = analyzeSamples(morae(40), SR, { label: "atk40" });
    const slow = analyzeSamples(morae(95), SR, { label: "atk95" });
    assert.ok(
      Math.abs(fast.features.maxAttackTimeSec - slow.features.maxAttackTimeSec) < 0.04,
      `sharpest instant moved: ${fast.features.maxAttackTimeSec} vs ${slow.features.maxAttackTimeSec}`
    );
    assert.ok(
      slow.features.voiceAttackMs > fast.features.voiceAttackMs * 1.6,
      `voiceAttackMs ${fast.features.voiceAttackMs} -> ${slow.features.voiceAttackMs}`
    );
    assert.ok(
      fast.features.voiceAttackSharpestMs + 8 < fast.features.voiceAttackMs,
      `sharpest ${fast.features.voiceAttackSharpestMs} was not set aside from median ${fast.features.voiceAttackMs}`
    );
    const f66Fast = getFalsifierResult(fast, "F66_VOICE_ATTACK_RISE");
    const f66Slow = getFalsifierResult(slow, "F66_VOICE_ATTACK_RISE");
    assert.ok(
      f66Fast.score - f66Slow.score >= 0.15,
      `F66 score ${f66Fast.score} -> ${f66Slow.score} (ms ${fast.features.voiceAttackMs} -> ${slow.features.voiceAttackMs})`
    );

    const bursts = (earlyAmp) => {
      const dur = 0.95;
      const n = Math.round(SR * dur);
      const s = new Float32Array(n);
      const rand = mulberry32(7);
      const addVowel = (t0, durV, amp) => {
        for (let i = Math.round(t0 * SR); i < Math.min(n, Math.round((t0 + durV) * SR)); i++) {
          const t = i / SR;
          const u = (t - t0) / durV;
          const e = Math.sin(Math.PI * Math.min(1, Math.max(0, u)));
          const ph = 2 * Math.PI * 280 * t;
          s[i] += amp * e * (Math.sin(ph) + 0.28 * Math.sin(2 * ph));
        }
      };
      const addBurst = (t0, amp) => {
        let prev = 0;
        for (let i = Math.round(t0 * SR); i < Math.min(n, Math.round((t0 + 0.012) * SR)); i++) {
          const w = rand() * 2 - 1;
          const hp = w - 0.92 * prev;
          prev = w;
          s[i] += amp * hp;
        }
      };
      addBurst(0.12, earlyAmp);
      addVowel(0.14, 0.2, 0.34);
      addBurst(0.55, 0.85);
      addVowel(0.57, 0.2, 0.34);
      return s;
    };
    const bright = analyzeSamples(bursts(0.7), SR, { label: "burst_bright" });
    const softened = analyzeSamples(bursts(0.07), SR, { label: "burst_soft" });
    const f67Bright = getFalsifierResult(bright, "F67_BURST_VOWEL_HF_CONTRAST");
    const f67Soft = getFalsifierResult(softened, "F67_BURST_VOWEL_HF_CONTRAST");
    assert.ok(bright.features.burstVowelHfCount >= 2, `expected two bursts, got ${bright.features.burstVowelHfCount}`);
    assert.ok(softened.features.burstVowelHfCount >= 2, `softened burst count ${softened.features.burstVowelHfCount}`);
    assert.ok(
      bright.features.burstVowelHfDeltaDb > softened.features.burstVowelHfDeltaDb + 8,
      `softest-burst delta ${bright.features.burstVowelHfDeltaDb} vs ${softened.features.burstVowelHfDeltaDb}`
    );
    assert.ok(
      f67Bright.score - f67Soft.score >= 0.1,
      `F67 ${f67Bright.score} -> ${f67Soft.score} (delta ${bright.features.burstVowelHfDeltaDb} vs ${softened.features.burstVowelHfDeltaDb})`
    );
    assert.ok(
      softened.features.burstVowelHfTimeSec < 0.4,
      `softest burst hid behind the later peak at ${softened.features.burstVowelHfTimeSec}s`
    );

    const nasalPhrase = (nasalAmp, releaseMs) => {
      const dur = 0.75;
      const n = Math.round(SR * dur);
      const s = new Float32Array(n);
      const rel = releaseMs / 1000;
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        let env = 0;
        if (t >= 0.14 && t < 0.58) {
          const u = t - 0.14;
          const bodyDur = 0.44;
          const atk = u < 0.04 ? u / 0.04 : 1;
          const rem = bodyDur - u;
          const relE = rem < rel ? Math.max(0, rem / rel) : 1;
          env = 0.34 * atk * relE;
        }
        if (t >= 0.03 && t < 0.06) {
          const u = (t - 0.03) / 0.03;
          env = Math.max(env, nasalAmp * Math.sin(Math.PI * u));
        }
        s[i] = env * Math.sin(2 * Math.PI * 210 * t);
      }
      return s;
    };
    for (const releaseMs of [250, 8]) {
      const spiky = analyzeSamples(nasalPhrase(0.95, releaseMs), SR, { label: `nasal_spike_${releaseMs}` });
      const smooth = analyzeSamples(nasalPhrase(0.3, releaseMs), SR, { label: `nasal_smooth_${releaseMs}` });
      const f5Spike = getFalsifierResult(spiky, "F5_ABRUPT_TAIL");
      const f5Smooth = getFalsifierResult(smooth, "F5_ABRUPT_TAIL");
      assert.equal(
        f5Spike.triggered,
        f5Smooth.triggered,
        `F5 flipped after nasal smoothing at release ${releaseMs}ms: spike=${f5Spike.triggered} (${f5Spike.evidence}) smooth=${f5Smooth.triggered} (${f5Smooth.evidence})`
      );
      if (releaseMs >= 80) assert.equal(f5Smooth.triggered, false, f5Smooth.evidence);
      if (releaseMs < 20) assert.equal(f5Smooth.triggered, true, f5Smooth.evidence);
      const f68Spike = getFalsifierResult(spiky, "F68_NASAL_PEAK_PROMINENCE");
      const f68Smooth = getFalsifierResult(smooth, "F68_NASAL_PEAK_PROMINENCE");
      assert.ok(
        f68Spike.score > f68Smooth.score + 0.15,
        `F68 did not see the smoothed nasal: ${f68Spike.score} (${f68Spike.evidence}) vs ${f68Smooth.score} (${f68Smooth.evidence})`
      );
    }

    const resonant = (shaped) => {
      const dur = 0.7;
      const n = Math.round(SR * dur);
      const s = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        const env = smoothEnv(t, dur, 0.05, 0.1);
        const f0 = 180;
        let x = 0;
        for (let h = 1; h <= 36; h++) {
          const hz = f0 * h;
          if (hz > 6800) break;
          let a = 1 / h;
          if (shaped && hz >= 2800 && hz <= 3800) a *= 6.3;
          if (shaped && hz >= 4700 && hz <= 5200) a *= 0.32;
          x += a * Math.sin(2 * Math.PI * hz * t + 0.15 * h);
        }
        s[i] = env * x;
      }
      let pk = 0;
      for (let i = 0; i < n; i++) pk = Math.max(pk, Math.abs(s[i]));
      const g = pk > 1e-8 ? 0.45 / pk : 1;
      for (let i = 0; i < n; i++) s[i] *= g;
      return s;
    };
    const plain = analyzeSamples(resonant(false), SR, { label: "res_plain" });
    const shaped = analyzeSamples(resonant(true), SR, { label: "res_shaped" });
    const f69Plain = getFalsifierResult(plain, "F69_RESONANCE_PEAK_BAND");
    const f69Shaped = getFalsifierResult(shaped, "F69_RESONANCE_PEAK_BAND");
    const f70Plain = getFalsifierResult(plain, "F70_RESONANCE_DIP_BAND");
    const f70Shaped = getFalsifierResult(shaped, "F70_RESONANCE_DIP_BAND");
    assert.ok(
      shaped.features.resPeakRelDb > plain.features.resPeakRelDb + 8,
      `peak rel ${plain.features.resPeakRelDb} -> ${shaped.features.resPeakRelDb}`
    );
    assert.ok(
      shaped.features.resDipDepthDb > plain.features.resDipDepthDb + 4,
      `dip depth ${plain.features.resDipDepthDb} -> ${shaped.features.resDipDepthDb}`
    );
    assert.ok(f69Shaped.score > f69Plain.score + 0.15, `F69 ${f69Plain.score} -> ${f69Shaped.score}`);
    assert.ok(f70Shaped.score > f70Plain.score + 0.1, `F70 ${f70Plain.score} -> ${f70Shaped.score}`);
    for (const id of ["F31_PRESSED_STRAIN", "F35_SYNTHETIC_TUBE_FLATNESS", "F40_SYMMETRIC_GLOTTAL_SPIKE"]) {
      assert.ok(DEFAULT_FALSIFIERS.some((f) => f.id === id), id);
    }

    const cmp = formatCompareForLLM({
      a: { label: "before", verdict: "REJECTED_UNKAWAII", triggeredCount: 1 },
      b: { label: "after", verdict: "SURVIVED_KAWAII_CANDIDATE", triggeredCount: 0 },
      deltas: [
        {
          id: "F38_SPECTRUM_PEAK_DULLNESS",
          aScore: 0.82,
          bScore: 0.12,
          deltaBMinusA: -0.7,
          aTriggered: true,
          bTriggered: false,
        },
      ],
    });
    assert.match(cmp, /F38_SPECTRUM_PEAK_DULLNESS/);
    assert.match(cmp, /excluded from improvement evidence/);
  });

  it("F66 resists mid-vowel glottal beating and avoids n=2->3 cliff inversion", () => {
    const glottalSyllables = (attackMs, syllableCount = 4) => {
      const dur = 1.45;
      const n = Math.round(SR * dur);
      const s = new Float32Array(n);
      const starts = [0.08, 0.42, 0.76, 1.10].slice(0, syllableCount);
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        let env = 0;
        for (const st of starts) {
          const u = t - st;
          if (u < 0 || u >= 0.26) continue;
          const atk = attackMs / 1000;
          let e = u < atk ? u / atk : 1;
          if (u >= atk && u < 0.20) e *= 1 - 0.24 * (1 - Math.cos(2 * Math.PI * 16 * (u - atk))) * 0.5;
          const rem = 0.26 - u;
          if (rem < 0.06) e *= rem / 0.06;
          env = Math.max(env, 0.35 * e);
        }
        let g = 0;
        for (let h = 1; h <= 8; h++) g += (1 / Math.pow(h, 0.85)) * Math.cos(2 * Math.PI * 310 * h * t);
        s[i] = env * g * 0.28;
      }
      return s;
    };

    const r14 = analyzeSamples(glottalSyllables(14, 4), SR, { label: "glot_atk14" });
    const r35 = analyzeSamples(glottalSyllables(35, 4), SR, { label: "glot_atk35" });
    const r75 = analyzeSamples(glottalSyllables(75, 4), SR, { label: "glot_atk75" });
    const f14 = getFalsifierResult(r14, "F66_VOICE_ATTACK_RISE");
    const f35 = getFalsifierResult(r35, "F66_VOICE_ATTACK_RISE");
    const f75 = getFalsifierResult(r75, "F66_VOICE_ATTACK_RISE");

    assert.equal(f14.triggered, true, f14.evidence);
    assert.equal(f35.triggered, false, f35.evidence);
    assert.equal(f75.triggered, false, f75.evidence);
    assert.ok(r35.features.voiceAttackMs >= 22 && r35.features.voiceAttackMs <= 36, f35.evidence);
    assert.ok(r75.features.voiceAttackMs >= 50, f75.evidence);
    assert.ok(f14.score > f35.score && f35.score > f75.score + 0.25, `${f14.score} > ${f35.score} > ${f75.score}`);

    // 3-syllable clip (kept count = 2 after setting aside sharpest) must still detect a 10ms sharp attack rather than returning score=0
    const r3SyllSharp = analyzeSamples(glottalSyllables(10, 3), SR, { label: "glot_3syll_10ms" });
    const f3Syll = getFalsifierResult(r3SyllSharp, "F66_VOICE_ATTACK_RISE");
    assert.equal(f3Syll.triggered, true, f3Syll.evidence);
  });
  it("legato mirror axes (F71-F74): formant seam, P75 C->V handoff, sonorant gate cliff, and post-AGC sway", () => {
    // 1. F71_PHONEME_SEAM_STEP: smooth 65ms formant glide vs instant staircase formant steps
    const synthFormantSeq = (glideSec) => {
      const dur = 1.35;
      const n = Math.round(SR * dur);
      const s = new Float32Array(n);
      const targets = [
        [750, 1250],
        [320, 2350],
        [480, 950],
        [620, 1850],
        [340, 2250],
        [740, 1220],
      ];
      const segDur = dur / targets.length;
      let ph0 = 0;
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        const env = smoothEnv(t, dur, 0.06, 0.12) * (0.82 + 0.18 * Math.sin(2 * Math.PI * 5.2 * t));
        const pos = t / segDur;
        const k = Math.min(targets.length - 1, Math.floor(pos));
        const rem = (pos - k) * segDur;
        let w = 0;
        if (glideSec > 0 && k + 1 < targets.length && rem > segDur - glideSec) {
          const u = (rem - (segDur - glideSec)) / glideSec;
          w = 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, Math.max(0, u)));
        }
        const kNext = Math.min(targets.length - 1, k + 1);
        const f1 = targets[k][0] * (1 - w) + targets[kNext][0] * w;
        const f2 = targets[k][1] * (1 - w) + targets[kNext][1] * w;
        const f0 = 235 + 18 * Math.sin(2 * Math.PI * 3.2 * t);
        ph0 += (2 * Math.PI * f0) / SR;
        let x = 0;
        for (let h = 1; h <= 16; h++) {
          const hz = f0 * h;
          const g1 = Math.exp(-0.5 * Math.pow((hz - f1) / 110, 2));
          const g2 = Math.exp(-0.5 * Math.pow((hz - f2) / 160, 2));
          x += ((0.22 + 1.5 * g1 + 1.15 * g2) / Math.pow(h, 0.65)) * Math.sin(h * ph0);
        }
        // Step jump also introduces abrupt resonator level jump when unglided
        const stepAmp = glideSec === 0 && k % 2 === 1 ? 0.55 : 1.0;
        s[i] = 0.18 * env * stepAmp * x;
      }
      return s;
    };

    const repGlide = analyzeSamples(synthFormantSeq(0.085), SR, { label: "f71_glide" });
    const repStep = analyzeSamples(synthFormantSeq(0.0), SR, { label: "f71_step" });
    const f71Glide = getFalsifierResult(repGlide, "F71_PHONEME_SEAM_STEP");
    const f71Step = getFalsifierResult(repStep, "F71_PHONEME_SEAM_STEP");
    assert.equal(repStep.verdict, "SURVIVED_KAWAII_CANDIDATE", "F71 must remain non-veto under core_veto");
    assert.equal(f71Glide.triggered, false, f71Glide.evidence);
    assert.equal(f71Step.triggered, true, f71Step.evidence);
    assert.ok(f71Step.score > f71Glide.score + 0.25, `${f71Glide.score} -> ${f71Step.score}`);

    // 2. F72_CV_HANDOFF_DISTRIBUTION: 1 soft burst + 3 sharp bursts (fools F67 min, caught by F72 P75!)
    const synthMultiBursts = (sharpAmp) => {
      const dur = 1.25;
      const n = Math.round(SR * dur);
      const s = new Float32Array(n);
      const rand = mulberry32(42);
      const amps = [0.06, sharpAmp, sharpAmp, sharpAmp];
      const starts = [0.08, 0.36, 0.64, 0.92];
      for (let idx = 0; idx < 4; idx++) {
        const bStart = starts[idx];
        let prev = 0;
        for (let i = Math.round(bStart * SR); i < Math.round((bStart + 0.016) * SR); i++) {
          const w = rand() * 2 - 1;
          const hp = w - 0.92 * prev;
          prev = w;
          s[i] += amps[idx] * hp;
        }
        const vStart = bStart + 0.032;
        const vDur = 0.19;
        for (let i = Math.round(vStart * SR); i < Math.min(n, Math.round((vStart + vDur) * SR)); i++) {
          const u = (i / SR - vStart) / vDur;
          const e = Math.sin(Math.PI * u);
          const ph = 2 * Math.PI * 270 * (i / SR);
          let vSig = 0;
          for (let h = 1; h <= 16; h++) vSig += (1 / Math.pow(h, 0.9)) * Math.sin(h * ph);
          s[i] += 0.24 * e * vSig;
        }
      }
      return s;
    };

    const repMixedSharp = analyzeSamples(synthMultiBursts(0.55), SR, { label: "f72_mixed_sharp" });
    const repAllCushioned = analyzeSamples(synthMultiBursts(0.06), SR, { label: "f72_all_soft" });
    const f67Mixed = getFalsifierResult(repMixedSharp, "F67_BURST_VOWEL_HF_CONTRAST");
    const f72Mixed = getFalsifierResult(repMixedSharp, "F72_CV_HANDOFF_DISTRIBUTION");
    const f72Soft = getFalsifierResult(repAllCushioned, "F72_CV_HANDOFF_DISTRIBUTION");
    assert.equal(f67Mixed.triggered, false, `F67 min should stay low due to 1st soft burst: ${f67Mixed.evidence}`);
    assert.equal(f72Mixed.triggered, true, `F72 P75 must catch the 3 sharp bursts: ${f72Mixed.evidence}`);
    assert.equal(f72Soft.triggered, false, f72Soft.evidence);
    assert.ok(f72Mixed.score > f72Soft.score + 0.25, `${f72Soft.score} -> ${f72Mixed.score}`);

    // 3. F73_SONORANT_GATE_CLIFF: abrupt oral->murmur gate blackout (no upward RMS spike -> F68 silent, F73 catches!)
    const synthSonorantGate = (fadeSec) => {
      const dur = 1.25;
      const n = Math.round(SR * dur);
      const s = new Float32Array(n);
      const windows = [[0.24, 0.31], [0.56, 0.63], [0.88, 0.95]];
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        const env = smoothEnv(t, dur, 0.06, 0.12) * (0.82 + 0.18 * Math.sin(2 * Math.PI * 5.0 * t));
        let nasalW = 0;
        for (const [a, b] of windows) {
          if (fadeSec <= 0.004) {
            if (t >= a && t <= b) nasalW = 1;
          } else if (t >= a - fadeSec && t <= b + fadeSec) {
            const uIn = Math.min(1, Math.max(0, (t - (a - fadeSec)) / (2 * fadeSec)));
            const uOut = Math.min(1, Math.max(0, (b + fadeSec - t) / (2 * fadeSec)));
            const u = Math.min(uIn, uOut);
            nasalW = Math.max(nasalW, 0.5 - 0.5 * Math.cos(Math.PI * u));
          }
        }
        const ph = 2 * Math.PI * 265 * t;
        const murmur = Math.sin(ph) + 0.35 * Math.sin(2 * ph);
        let oral = 0;
        for (let h = 4; h <= 12; h++) oral += (0.55 / Math.pow(h - 2, 0.5)) * Math.sin(h * ph);
        const levelDip = 1 - 0.25 * nasalW; // Slight dip, never an upward spike!
        s[i] = 0.28 * env * levelDip * (murmur + (1 - nasalW) * oral);
      }
      return s;
    };

    const repCliff = analyzeSamples(synthSonorantGate(0.001), SR, { label: "f73_cliff" });
    const repVelarGlide = analyzeSamples(synthSonorantGate(0.055), SR, { label: "f73_glide" });
    const f68Cliff = getFalsifierResult(repCliff, "F68_NASAL_PEAK_PROMINENCE");
    const f73Cliff = getFalsifierResult(repCliff, "F73_SONORANT_GATE_CLIFF");
    const f73Glide = getFalsifierResult(repVelarGlide, "F73_SONORANT_GATE_CLIFF");
    assert.equal(f68Cliff.triggered, false, `No upward spike for F68: ${f68Cliff.evidence}`);
    assert.equal(f73Cliff.triggered, true, f73Cliff.evidence);
    assert.equal(f73Glide.triggered, false, f73Glide.evidence);
    assert.ok(f73Cliff.score > f73Glide.score + 0.25, `${f73Glide.score} -> ${f73Cliff.score}`);

    // 4. F74_POST_AGC_GAIN_SWAY: source-coupled prosodic voice vs post-hoc sliding-RMS AGC leveler
    const makeSourceCoupledSpeech = () => {
      const dur = 1.5;
      const n = Math.round(SR * dur);
      const x = new Float32Array(n);
      let ph = 0;
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        const edge = smoothEnv(t, dur, 0.07, 0.14);
        // Prosodic pitch contour (+3.2..-2.8 st) co-driving subglottal intensity & harmonic brightness
        const st = 2.6 * Math.sin(2 * Math.PI * 1.4 * t) + 1.2 * Math.sin(2 * Math.PI * 4.6 * t);
        const f0 = 260 * Math.pow(2, st / 12);
        ph += (2 * Math.PI * f0) / SR;
        const amp = Math.pow(10, (1.65 * st) / 20); // ~1.65 dB/st Titze (1989) coupling
        const bright = Math.max(0.2, 0.6 + 0.12 * st);
        let sig = Math.sin(ph) + 0.5 * Math.sin(2 * ph);
        for (let h = 3; h <= 10; h++) sig += (bright / h) * Math.sin(h * ph);
        x[i] = 0.16 * edge * amp * sig;
      }
      return x;
    };

    const applyPostAgc = (src) => {
      const out = new Float32Array(src.length);
      const win = Math.round(SR * 0.055);
      let runSq = 0;
      let gSm = 1;
      const targetRms = 0.14;
      for (let i = 0; i < src.length; i++) {
        runSq += src[i] * src[i];
        if (i >= win) runSq -= src[i - win] * src[i - win];
        const curRms = Math.sqrt(Math.max(0, runSq) / Math.min(i + 1, win));
        const desired = curRms > 0.015 ? Math.min(3.5, Math.max(0.25, Math.pow(targetRms / curRms, 1.15))) : 1;
        gSm = 0.996 * gSm + 0.004 * desired;
        out[i] = src[i] * gSm;
      }
      return out;
    };

    const naturalSpeech = makeSourceCoupledSpeech();
    const leveledSpeech = applyPostAgc(naturalSpeech);
    const repNat = analyzeSamples(naturalSpeech, SR, { label: "f74_natural" });
    const repAgc = analyzeSamples(leveledSpeech, SR, { label: "f74_post_agc" });
    const f74Nat = getFalsifierResult(repNat, "F74_POST_AGC_GAIN_SWAY");
    const f74Agc = getFalsifierResult(repAgc, "F74_POST_AGC_GAIN_SWAY");
    assert.equal(f74Nat.triggered, false, f74Nat.evidence);
    assert.equal(f74Agc.triggered, true, f74Agc.evidence);
    assert.ok(f74Agc.score > f74Nat.score + 0.35, `${f74Nat.score} -> ${f74Agc.score}`);
  });

  it("v0.13.1 legato calibration: sub-frame >2.5kHz click crest in F72 and C1 nasal-murmur continuity in F73", () => {
    // (a) F72 catches single-sample high-crest release click even when 10ms average burst RMS is modest
    const synthClickVsCushion = (withImpulse) => {
      const dur = 1.25;
      const n = Math.round(SR * dur);
      const s = new Float32Array(n);
      const rand = mulberry32(99);
      const starts = [0.08, 0.38, 0.68, 0.98];
      for (const bStart of starts) {
        let prev = 0;
        for (let i = Math.round(bStart * SR); i < Math.round((bStart + 0.018) * SR); i++) {
          const w = rand() * 2 - 1;
          const hp = w - 0.90 * prev;
          prev = w;
          s[i] += 0.045 * hp;
        }
        const vStart = bStart + 0.022;
        if (withImpulse) {
          const ic = Math.round((vStart - 0.002) * SR);
          s[ic] += 0.72;
          s[ic + 1] -= 0.68;
        }
        const vDur = 0.19;
        for (let i = Math.round(vStart * SR); i < Math.min(n, Math.round((vStart + vDur) * SR)); i++) {
          const u = (i / SR - vStart) / vDur;
          const e = Math.sin(Math.PI * u);
          const ph = 2 * Math.PI * 265 * (i / SR);
          let vSig = 0;
          for (let h = 1; h <= 14; h++) vSig += (1 / Math.pow(h, 0.95)) * Math.sin(h * ph);
          s[i] += 0.24 * e * vSig;
        }
      }
      return s;
    };
    const rClick = analyzeSamples(synthClickVsCushion(true), SR, { label: "f72_subframe_click" });
    const rCush = analyzeSamples(synthClickVsCushion(false), SR, { label: "f72_subframe_cush" });
    assert.ok(rClick.features.cvHandoffCrestP75 > rCush.features.cvHandoffCrestP75 + 1.5);
    assert.ok(rClick.features.cvHandoffP75Db > rCush.features.cvHandoffP75Db + 3.0);

    // (b) F73 distinguishes a 58ms C1 bell alveolar nasal seal (unbroken murmur) from a 1ms binary gate cliff
    const synthBellNasal = () => {
      const dur = 1.25;
      const n = Math.round(SR * dur);
      const s = new Float32Array(n);
      const centers = [0.28, 0.60, 0.92];
      const halfSpan = 0.046; // 92ms total C1 cosine bell (56ms core + anticipatory/carryover velar port)
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        const env = smoothEnv(t, dur, 0.06, 0.12);
        let nasalW = 0;
        for (const c of centers) {
          const d = Math.abs(t - c);
          if (d < halfSpan) nasalW = Math.max(nasalW, 0.5 + 0.5 * Math.cos((Math.PI * d) / halfSpan));
        }
        const ph = 2 * Math.PI * 265 * t;
        const murmur = Math.sin(ph) + 0.38 * Math.sin(2 * ph);
        let oral = 0;
        for (let h = 4; h <= 12; h++) oral += (0.52 / Math.pow(h - 2, 0.5)) * Math.sin(h * ph);
        s[i] = 0.28 * env * (1 - 0.14 * nasalW) * (murmur + (1 - 0.90 * nasalW) * oral);
      }
      return s;
    };
    const rBell = analyzeSamples(synthBellNasal(), SR, { label: "f73_crisp_bell_nasal" });
    const f73Bell = getFalsifierResult(rBell, "F73_SONORANT_GATE_CLIFF");
    assert.equal(f73Bell.triggered, false, `Crisp C1 bell nasal with steady murmur must pass F73: ${f73Bell.evidence}`);
  });

  it("v0.14.0 next-gen kawaii mirrors (F75-F77): LPC spurious palatal glide, metronomic mora clock, and dead digital pause", () => {
    const SR = 24000;
    // Helper: 2-formant all-pole resonator voice synthesizer
    function synthFormantPhrase(durSec, f2Fn, envFn, f0Fn) {
      const N = Math.round(SR * durSec);
      const out = new Float32Array(N);
      let ph = 0;
      let y1_1 = 0, y1_2 = 0, y2_1 = 0, y2_2 = 0;
      for (let i = 0; i < N; i++) {
        const t = i / SR;
        const env = envFn(t);
        const f0 = f0Fn(t);
        ph += (2 * Math.PI * f0) / SR;
        // Glottal-like rich harmonic pulse
        const glot =
          0.55 * Math.sin(ph) +
          0.32 * Math.sin(2 * ph + 0.2) +
          0.20 * Math.sin(3 * ph + 0.4) +
          0.14 * Math.sin(4 * ph + 0.6) +
          0.10 * Math.sin(5 * ph + 0.8) +
          0.08 * Math.sin(6 * ph + 1.0) +
          0.06 * Math.sin(7 * ph + 1.2) +
          0.05 * Math.sin(8 * ph + 1.4);
        const f1 = 520;
        const bw1 = 85;
        const r1 = Math.exp((-Math.PI * bw1) / SR);
        const a1_1 = -2 * r1 * Math.cos((2 * Math.PI * f1) / SR);
        const a1_2 = r1 * r1;
        const v1 = (1 - r1) * glot - a1_1 * y1_1 - a1_2 * y1_2;
        y1_2 = y1_1;
        y1_1 = v1;

        const f2 = f2Fn(t);
        const bw2 = 110;
        const r2 = Math.exp((-Math.PI * bw2) / SR);
        const a2_1 = -2 * r2 * Math.cos((2 * Math.PI * f2) / SR);
        const a2_2 = r2 * r2;
        const v2 = (1 - r2) * v1 - a2_1 * y2_1 - a2_2 * y2_2;
        y2_2 = y2_1;
        y2_1 = v2;
        out[i] = 0.28 * env * v2;
      }
      return out;
    }

    // (1) F75: Smooth 2nd-order F2 glide vs spurious 35ms palatal hump (/j/ warp) at syllable transitions
    const syllEnv = (t) => {
      const fade = Math.min(1, t / 0.06, (1.35 - t) / 0.12);
      const mod = 0.72 + 0.28 * Math.sin(2 * Math.PI * 5.2 * t);
      return Math.max(0, fade * mod);
    };
    const f0Curve = (t) => 285 + 24 * Math.sin(Math.PI * (t / 1.35));
    const smoothF2 = synthFormantPhrase(
      1.35,
      (t) => 1450 + 520 * Math.sin(2 * Math.PI * 1.6 * t),
      syllEnv,
      f0Curve
    );
    const warpedF2 = synthFormantPhrase(
      1.35,
      (t) => {
        let base = 1450 + 380 * Math.sin(2 * Math.PI * 1.6 * t);
        for (const c of [0.32, 0.64, 0.96]) {
          const d = (t - c) / 0.022;
          if (Math.abs(d) < 1) base += 920 * (0.5 + 0.5 * Math.cos(Math.PI * d));
        }
        return base;
      },
      syllEnv,
      f0Curve
    );
    const rSmooth = analyzeSamples(smoothF2, SR, { label: "f75_smooth_2nd_order" });
    const rWarped = analyzeSamples(warpedF2, SR, { label: "f75_palatal_warp" });
    const f75Smooth = getFalsifierResult(rSmooth, "F75_LPC_FORMANT_GLIDE_WARP");
    const f75Warped = getFalsifierResult(rWarped, "F75_LPC_FORMANT_GLIDE_WARP");
    assert.equal(f75Smooth.triggered, false, `Smooth 2nd-order F2 must pass F75: ${f75Smooth.evidence}`);
    assert.equal(f75Warped.triggered, true, `Spurious palatal F2 humps must trigger F75: ${f75Warped.evidence}`);
    assert.equal(rWarped.verdict, "SURVIVED_KAWAII_CANDIDATE", "F75 must remain diagnostic under core_veto");

    // (2) F76: Metronomic equal-grid 150ms moras vs elastic moras with phrase-final lengthening
    function makeMoraTrain(centers, holds) {
      return synthFormantPhrase(
        1.35,
        (t) => 1550 + 280 * Math.cos(2 * Math.PI * 2.1 * t),
        (t) => {
          let e = 0;
          for (let k = 0; k < centers.length; k++) {
            const u = (t - centers[k]) / holds[k];
            if (Math.abs(u) < 1) e = Math.max(e, 0.5 + 0.5 * Math.cos(Math.PI * u));
          }
          return e;
        },
        (t) => 305 - 32 * (t / 1.35) + 18 * Math.sin(2 * Math.PI * 2.5 * t)
      );
    }
    const metroSig = makeMoraTrain(
      [0.14, 0.29, 0.44, 0.59, 0.74, 0.89, 1.04],
      [0.072, 0.072, 0.072, 0.072, 0.072, 0.072, 0.072]
    );
    const elasticSig = makeMoraTrain(
      [0.13, 0.25, 0.42, 0.54, 0.73, 0.87, 1.09],
      [0.065, 0.058, 0.082, 0.060, 0.086, 0.064, 0.135]
    );
    const rMetro = analyzeSamples(metroSig, SR, { label: "f76_metronomic" });
    const rElast = analyzeSamples(elasticSig, SR, { label: "f76_elastic" });
    const f76Metro = getFalsifierResult(rMetro, "F76_METRONOMIC_MORA_RIGIDITY");
    const f76Elast = getFalsifierResult(rElast, "F76_METRONOMIC_MORA_RIGIDITY");
    assert.equal(f76Metro.triggered, true, `Metronomic mora grid must trigger F76: ${f76Metro.evidence}`);
    assert.equal(f76Elast.triggered, false, `Elastic phrase-final mora timing must pass F76: ${f76Elast.evidence}`);

    // (3) F77: Two-clause speech with dead 0.0 digital pause vs gentle inspiratory breath pause
    const makeTwoClause = (withBreath) => {
      const N = Math.round(SR * 1.55);
      const s = synthFormantPhrase(
        1.55,
        (t) => 1500 + 300 * Math.sin(2 * Math.PI * 2.3 * t),
        (t) => {
          if (t >= 0.06 && t <= 0.58) {
            return Math.min(1, (t - 0.06) / 0.06, (0.58 - t) / (withBreath ? 0.09 : 0.012)) * (0.78 + 0.22 * Math.sin(2 * Math.PI * 6 * t));
          }
          if (t >= 0.88 && t <= 1.46) {
            return Math.min(1, (t - 0.88) / 0.06, (1.46 - t) / 0.11) * (0.78 + 0.22 * Math.sin(2 * Math.PI * 5.5 * t));
          }
          return 0;
        },
        (t) => 295 + 22 * Math.sin(2 * Math.PI * 1.4 * t)
      );
      if (withBreath) {
        const rand = mulberry32(919);
        let lp1 = 0, lp2 = 0;
        for (let i = Math.round(0.60 * SR); i < Math.round(0.86 * SR); i++) {
          const u = (i / SR - 0.60) / 0.26;
          const bEnv = Math.sin(Math.PI * u);
          const wn = rand() * 2 - 1;
          lp1 = 0.72 * lp1 + 0.28 * wn;
          lp2 = 0.92 * lp2 + 0.08 * lp1;
          s[i] += 0.0045 * bEnv * (lp1 - lp2);
        }
      }
      return s;
    };
    const rDead = analyzeSamples(makeTwoClause(false), SR, { label: "f77_dead_pause" });
    const rBreath = analyzeSamples(makeTwoClause(true), SR, { label: "f77_breath_pause" });
    const f77Dead = getFalsifierResult(rDead, "F77_DEAD_DIGITAL_PAUSE");
    const f77Breath = getFalsifierResult(rBreath, "F77_DEAD_DIGITAL_PAUSE");
    assert.equal(f77Dead.triggered, true, `Dead zero-fill pause must trigger F77: ${f77Dead.evidence}`);
    assert.equal(f77Breath.triggered, false, `Soft inspiratory breath pause must pass F77: ${f77Breath.evidence}`);
  });
});
