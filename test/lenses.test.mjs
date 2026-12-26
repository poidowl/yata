import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  encodeWavBuffer,
  evaluateMimi01,
  measureCrossBandLink1D,
  measureAirCaress1D,
  measureFlightVowelSvd,
  measureVowelSobriety,
  measureFlightFromKoeBytes,
  analyzeLagRgb,
  renderLagPng,
  renderLagSvg,
  inspectGenesisOperators,
  inspectGenesisArtifact,
  analyzeSamples,
  compareReports,
  analyzePhysicalLenses,
} from "../unkawaii_detector.mjs";
import { encodeGvoxSpell } from "../src/lenses/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, "..", "unkawaii_detector.mjs");

function seededRng(seed = 20261226) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296 * 2 - 1;
  };
}

function makeFormantPulse(sr, durSec, f0Fn, formants, amp = 0.45) {
  const n = Math.floor(sr * durSec);
  const out = new Float32Array(n);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const f0 = f0Fn(t);
    phase += (2 * Math.PI * f0) / sr;
    const [f1, f2, f3] = formants(t);
    let y = 0;
    const maxH = Math.min(28, Math.floor((sr * 0.45) / f0));
    for (let h = 1; h <= maxH; h++) {
      const freq = h * f0;
      const g1 = Math.exp(-((freq - f1) ** 2) / (2 * 130 ** 2));
      const g2 = 0.7 * Math.exp(-((freq - f2) ** 2) / (2 * 220 ** 2));
      const g3 = 0.4 * Math.exp(-((freq - f3) ** 2) / (2 * 320 ** 2));
      const tilt = 1 / Math.pow(h, 0.9);
      const gain = tilt * (0.12 + g1 + g2 + g3);
      y += gain * Math.sin(h * phase + 0.15 * h);
    }
    const env = Math.min(1, t / 0.03) * Math.min(1, (durSec - t) / 0.04);
    out[i] = y * env;
  }
  let peak = 1e-6;
  for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(out[i]));
  for (let i = 0; i < n; i++) out[i] = (out[i] / peak) * amp;
  return out;
}

function makeColoredNoise(sr, durSec, alphaPower, seed = 42) {
  const rng = seededRng(seed);
  const n = Math.floor(sr * durSec);
  const out = new Float32Array(n);
  if (alphaPower === 0) {
    for (let i = 0; i < n; i++) out[i] = 0.25 * rng();
    return out;
  }
  if (alphaPower === 1) {
    // Paul Kellet pink noise filter
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    for (let i = 0; i < n; i++) {
      const w = rng();
      b0 = 0.99886 * b0 + w * 0.0555179;
      b1 = 0.99332 * b1 + w * 0.0750759;
      b2 = 0.96900 * b2 + w * 0.1538520;
      b3 = 0.86650 * b3 + w * 0.3104856;
      b4 = 0.55000 * b4 + w * 0.5329522;
      b5 = -0.7616 * b5 - w * 0.0168980;
      out[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.04;
      b6 = w * 0.115926;
    }
    return out;
  }
  // Brown noise (1/f^2)
  let acc = 0;
  for (let i = 0; i < n; i++) {
    acc = 0.997 * acc + rng() * 0.03;
    out[i] = Math.max(-0.8, Math.min(0.8, acc));
  }
  return out;
}

test("MIMI 0.1: passes clean signal, localizes >3 kHz burst (SOLO & REF), handles silence/short", () => {
  const sr = 24000;
  const clean = new Float32Array(sr * 0.6);
  for (let i = 0; i < clean.length; i++) {
    const t = i / sr;
    clean[i] = 0.35 * Math.sin(2 * Math.PI * 300 * t) + 0.01 * Math.sin(2 * Math.PI * 5200 * t);
  }
  const cleanRes = evaluateMimi01(clean, sr);
  assert.equal(cleanRes.rules.SOLO.status, "PASS");
  assert.equal(cleanRes.rules.SOLO.count, 0);

  const burst = Float32Array.from(clean);
  const start = Math.round(0.30 * sr);
  for (let i = 0; i < Math.round(0.005 * sr); i++) {
    burst[start + i] += 0.35 * Math.sin((2 * Math.PI * 5500 * i) / sr);
  }
  const burstRes = evaluateMimi01(burst, sr, clean);
  assert.equal(burstRes.rules.SOLO.status, "REVIEW");
  assert.ok(burstRes.rules.SOLO.count >= 1);
  assert.ok(Math.abs(burstRes.rules.SOLO.events[0].peakMs - 300) <= 15);
  assert.equal(burstRes.rules.REF.status, "REVIEW");
  assert.ok(burstRes.rules.REF.maxViolationDb > 0);

  assert.equal(evaluateMimi01(new Float32Array(0), sr).rules.SOLO.status, "NO_DATA");
  assert.equal(evaluateMimi01(new Float32Array(sr * 0.1), sr).rules.SOLO.status, "NO_DATA");
  assert.equal(evaluateMimi01(new Float32Array(sr * 0.2), sr).rules.SOLO.status, "PASS");
});

test("Link 01: distinguishes comodulated coherent signal from anti-phase desynced bands", () => {
  const sr = 24000;
  const n = Math.floor(sr * 1.0);
  const coherent = new Float32Array(n);
  const desync = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const mod = 0.55 + 0.40 * Math.sin(2 * Math.PI * 5 * t);
    const modOpp = 0.55 - 0.40 * Math.sin(2 * Math.PI * 5 * t);
    const lo = Math.sin(2 * Math.PI * 500 * t);
    const hi = Math.sin(2 * Math.PI * 5200 * t);
    coherent[i] = 0.3 * mod * (lo + 0.5 * hi);
    desync[i] = 0.3 * (mod * lo + 0.5 * modOpp * hi);
  }
  const ok = measureCrossBandLink1D(coherent, sr);
  const bad = measureCrossBandLink1D(desync, sr);
  assert.equal(ok.status, "COHERENT");
  assert.ok(ok.diffCosine > 0.5, `expected coherent > 0.5, got ${ok.diffCosine}`);
  assert.equal(bad.status, "DESYNC_SUSPECT");
  assert.ok(bad.diffCosine < 0.2, `expected desync < 0.2, got ${bad.diffCosine}`);
});

test("Air-Caress 1D: separates gentle mucosal wave with breath floor from clicky vacuum-pause signal", () => {
  const sr = 48000;
  const rng = seededRng(7);
  const n = sr;
  const gentle = new Float32Array(n);
  const harsh = new Float32Array(n);

  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const inPause = t >= 0.40 && t < 0.60;
    if (inPause) {
      gentle[i] = 0.0025 * rng(); // ~ -45 dB living breath floor
      harsh[i] = 0;               // dead digital vacuum
    } else {
      gentle[i] = 0.4 * Math.sin(2 * Math.PI * 220 * t) + 0.12 * Math.sin(2 * Math.PI * 440 * t);
      // Sharp periodic step/impulse clicks in cochlear band
      const phase = (i % 192);
      harsh[i] = phase < 3 ? 0.85 : (phase === 3 ? -0.6 : 0.05 * Math.sin(2 * Math.PI * 3600 * t));
    }
  }
  const gRes = measureAirCaress1D(gentle, sr);
  const hRes = measureAirCaress1D(harsh, sr);
  assert.ok(gRes.caressScorePct >= 70, `expected gentle >= 70, got ${gRes.caressScorePct}`);
  assert.equal(gRes.electricClickFlag, false);
  assert.equal(gRes.vacuumPauseFlag, false);
  assert.ok(hRes.caressScorePct < gRes.caressScorePct);
  assert.equal(hRes.electricClickFlag, true);
  assert.equal(hRes.vacuumPauseFlag, true);
});

test("Flight SVD & Vowel Sobriety: tracks formant motion, catches pharyngeal honk, reads KOE1", () => {
  const sr = 24000;
  const makeSmoothVowel = (durSec, f0 = 220) => {
    const n = Math.floor(sr * durSec);
    const out = new Float32Array(n);
    let ph = 0;
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      ph += (2 * Math.PI * f0) / sr;
      let y = 0;
      for (let h = 1; h <= 24; h++) {
        y += (1 / Math.pow(h, 1.15)) * Math.sin(h * ph + 0.15 * h);
      }
      out[i] = y * 0.3 * Math.min(1, t / 0.03) * Math.min(1, (durSec - t) / 0.04);
    }
    return out;
  };
  const staticVowel = makeSmoothVowel(0.8, 220);
  const movingVowels = makeFormantPulse(
    sr,
    1.2,
    (t) => 210 + 35 * Math.sin(2 * Math.PI * 1.4 * t),
    (t) => {
      const u = 0.5 + 0.5 * Math.sin(2 * Math.PI * 1.8 * t);
      return [320 + 500 * u, 2250 - 1350 * u, 2850 - 250 * u];
    }
  );
  const svdStatic = measureFlightVowelSvd(staticVowel, sr);
  const svdMoving = measureFlightVowelSvd(movingVowels, sr);
  assert.ok(svdMoving.tractSvd90 >= svdStatic.tractSvd90, `moving ${svdMoving.tractSvd90} < static ${svdStatic.tractSvd90}`);
  assert.equal(svdStatic.sobriety.status, "SOBER_CRISP");

  // Artificial mid-band narrow comb ripple (every ~2 ERB bands) to trigger PHARYNGEAL_HONK
  const nHonk = Math.floor(sr * 0.8);
  const honk = new Float32Array(nHonk);
  let ph = 0;
  for (let i = 0; i < nHonk; i++) {
    const f0 = 180;
    ph += (2 * Math.PI * f0) / sr;
    let y = 0;
    for (let h = 1; h <= 24; h++) {
      const freq = h * f0;
      const comb = (Math.floor(freq / 240) % 2 === 0 ? 1.0 : 0.04) * (freq < 2800 ? 1.0 : 0.1);
      y += (comb / Math.pow(h, 0.3)) * Math.sin(h * ph);
    }
    honk[i] = y * 0.08;
  }
  const honkSob = measureVowelSobriety(honk, sr);
  assert.equal(honkSob.status, "DRUNK_HONK_SUSPECT");
  assert.ok(honkSob.flags.includes("PHARYNGEAL_HONK"));

  // Synthetic KOE1 buffer (16-byte header + 24 x 52-byte frames)
  const nFr = 24;
  const koe = Buffer.alloc(16 + nFr * 52);
  koe.write("KOE1", 0, "ascii");
  for (let t = 0; t < nFr; t++) {
    const base = 16 + t * 52;
    koe.writeUInt16LE(220, base);
    for (let b = 0; b < 28; b++) {
      const val = Math.round(90 + 40 * Math.sin(0.35 * b + 0.3 * t));
      koe[base + 4 + b] = Math.max(0, Math.min(255, val));
    }
  }
  const koeRes = measureFlightFromKoeBytes(koe);
  assert.equal(koeRes.voicedFrames, nFr);
  assert.ok(koeRes.svd90 >= 1);
});

test("3-Tier Log-Lag RGB: asymmetry detection + valid PNG/SVG on speech and edge cases", () => {
  const sr = 24000;
  const n = Math.floor(sr * 0.5);
  const sym = new Float32Array(n);
  const asym = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    sym[i] = 0.4 * Math.sin(2 * Math.PI * 220 * t);
    // Asymmetric LF-like sawtooth closure snap
    const p = (t * 220) % 1;
    asym[i] = 0.4 * (p < 0.85 ? -1 + (2 * p) / 0.85 : 1 - (2 * (p - 0.85)) / 0.15);
  }
  const lagSym = analyzeLagRgb(sym, sr, { skipLinear: true, maxColumns: 32 });
  const lagAsym = analyzeLagRgb(asym, sr, { skipLinear: true, maxColumns: 32 });
  assert.ok(lagAsym.summary.glottalCoreAsym > lagSym.summary.glottalCoreAsym);

  for (const sig of [asym, new Float32Array(sr * 0.3), new Float32Array(120)]) {
    const lag = analyzeLagRgb(sig, sr, { skipLinear: true, maxColumns: 24 });
    const png = renderLagPng(lag, { width: 320, height: 180 });
    assert.equal(png[0], 0x89);
    assert.equal(png.toString("ascii", 1, 4), "PNG");
    assert.ok(png.includes(Buffer.from("IEND")));
    const svg = renderLagSvg(lag);
    assert.ok(svg.startsWith("<svg ") && svg.endsWith("</svg>"));
  }
});

test("Genesis v2.8 operator inverse & artifact inspector (GVOX, vessel, FS01, privacy audit)", () => {
  const sr = 48000;
  const white = makeColoredNoise(sr, 0.4, 0, 1);
  const pink = makeColoredNoise(sr, 0.4, 1, 2);
  const brown = makeColoredNoise(sr, 0.4, 2, 3);
  const opW = inspectGenesisOperators(white, sr, { maxHops: 12 });
  const opP = inspectGenesisOperators(pink, sr, { maxHops: 12 });
  const opB = inspectGenesisOperators(brown, sr, { maxHops: 12 });
  assert.ok(opW.alpha < opP.alpha && opP.alpha < opB.alpha, `alpha order W=${opW.alpha} P=${opP.alpha} B=${opB.alpha}`);
  assert.ok(opW.condensationS < 0.2 && opB.condensationS < 0.2);

  const modal = makeFormantPulse(sr, 0.4, () => 220, () => [500, 1500, 2600]);
  const modalWide = makeFormantPulse(sr, 0.4, () => 220, () => [620, 1860, 3220]);
  const opM = inspectGenesisOperators(modal, sr, { maxHops: 12 });
  const opMW = inspectGenesisOperators(modalWide, sr, { maxHops: 12 });
  assert.ok(opM.condensationS > 0.6, `expected modal s > 0.6, got ${opM.condensationS}`);
  assert.ok(opMW.lambdaEst > opM.lambdaEst, `expected dilated lambda ${opMW.lambdaEst} > ${opM.lambdaEst}`);

  // Synthetic minimal GVOX v1 binary round-trip via vowel-free spell
  const hdr = [1, 4, 2, 2, 4, 4, 20, 10, 0]; // version..nStopK=0
  const nameBytes = Buffer.from("test", "utf8");
  const rawParts = [
    ...hdr,
    nameBytes.length, ...nameBytes,
    0, 0, // synthSec
    6, 20, 50, // uBase, uShort, uLong
    0, 0, 0, 0, // pBaseQ
  ];
  for (let i = 0; i < 31; i++) {
    const v = i === 0 || (i >= 11 && i <= 17) || i === 26 ? 1000 : 0;
    rawParts.push(v & 255, (v >>> 8) & 255);
  }
  for (let i = 0; i < 4 + 2 * 4 + 4; i++) rawParts.push(0); // meanDct, basisDct, scales
  const raw = Uint8Array.from(rawParts);
  const deflated = zlib.deflateRawSync(raw, { level: 9 });
  const gvoxBytes = new Uint8Array(8 + deflated.length);
  gvoxBytes[0] = 71; gvoxBytes[1] = 86; gvoxBytes[2] = 79; gvoxBytes[3] = 88;
  gvoxBytes[4] = 1; gvoxBytes[5] = 0;
  gvoxBytes[6] = raw.length & 255; gvoxBytes[7] = (raw.length >>> 8) & 255;
  gvoxBytes.set(deflated, 8);
  const spell = encodeGvoxSpell(gvoxBytes);
  const gInfo = inspectGenesisArtifact(spell);
  assert.equal(gInfo.kind, "gvox");
  assert.equal(gInfo.ok, true);
  assert.equal(gInfo.fitsSingleQr, true);
  assert.equal(gInfo.zeroVowelsInSpellBody, true);
  assert.equal(gInfo.header.name, "test");
  assert.equal(gInfo.vessel.lambda, 1);

  // Poisoned JSON with forbidden raw audio key
  const badJson = inspectGenesisArtifact({ name: "leak", pcm: [0.1, 0.2] });
  assert.equal(badJson.ok, false);
  assert.ok(badJson.forbiddenKeys.includes("pcm"));

  // Valid FS01 packet
  const fs01 = Buffer.alloc(16 + 132 * 2);
  fs01.write("FS01", 0, "ascii");
  fs01.writeUInt32LE(48000, 4);
  fs01.writeUInt32LE(960, 8);
  fs01.writeUInt32LE(2, 12);
  fs01[16 + 2] = 100;
  const fInfo = inspectGenesisArtifact(fs01);
  assert.equal(fInfo.kind, "fs01");
  assert.equal(fInfo.ok, true);
  assert.equal(fInfo.frameCount, 2);
});

test("CLI & report integration: --lenses, --lag-png, --lag-svg, --inspect-genesis and line budgets", () => {
  const sr = 24000;
  const sig = makeFormantPulse(sr, 0.6, (t) => 220 + 20 * Math.sin(2 * Math.PI * 3 * t), () => [500, 1500, 2600]);
  const repA = analyzeSamples(sig, sr, { label: "a", includeLenses: true });
  const repB = analyzeSamples(sig, sr, { label: "b", includeLenses: true });
  assert.ok(repA.lenses && repA.lenses.mimi && repA.lenses.genesisOperators);
  assert.ok(compareReports(repA, repB).lensComparison);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yata-lenses-"));
  try {
    const wavPath = path.join(dir, "sample.wav");
    const lagPng = path.join(dir, "lag.png");
    const lagSvg = path.join(dir, "lag.svg");
    fs.writeFileSync(wavPath, encodeWavBuffer(sig, sr));

    // Compact view WITHOUT --lenses stays <= 32 lines
    const cRes = spawnSync(process.execPath, [CLI_PATH, wavPath, "--view", "compact"], { encoding: "utf8" });
    assert.equal(cRes.status, 0, cRes.stderr);
    assert.ok(cRes.stdout.trimEnd().split("\n").length <= 32);

    // --lenses JSON & LLM + --lag-png + --lag-svg
    const lRes = spawnSync(
      process.execPath,
      [CLI_PATH, wavPath, "--lenses", "--lag-png", lagPng, "--lag-svg", lagSvg],
      { encoding: "utf8" }
    );
    assert.equal(lRes.status, 0, lRes.stderr);
    assert.match(lRes.stdout, /PHYSICAL LENSES/);
    assert.ok(fs.existsSync(lagPng) && fs.readFileSync(lagPng).toString("ascii", 1, 4) === "PNG");
    assert.ok(fs.existsSync(lagSvg) && fs.readFileSync(lagSvg, "utf8").includes("<svg"));

    const gRes = spawnSync(process.execPath, [CLI_PATH, "--inspect-genesis", wavPath, "--format", "json"], {
      encoding: "utf8",
    });
    assert.equal(gRes.status, 0, gRes.stderr);
    const parsed = JSON.parse(gRes.stdout);
    assert.equal(parsed.kind, "wav");
    assert.ok(parsed.genesisOperators.condensationS > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
