/**
 * src/lenses/index.mjs — Unified Facade for Non-Veto Physical & Genesis Lenses (v0.14)
 *
 * Aggregates pure-JS, zero-dependency lenses harvested from poidowl/TTS-LABO and poidowl/genesis:
 *   - MIMI 0.1 (>3 kHz 5 ms boundary anomaly ear)
 *   - Link 01 (LR4 3 kHz cross-band envelope coherence)
 *   - Air-Caress 1D (jerk/curvature/cochlear click/pause floor kinematics)
 *   - Flight 28-Band Voiced SVD & Anti-Drunk Vowel Sobriety
 *   - Zero-FFT 3-Tier Log-Lag RGB Skeleton (0.25–760 ms)
 *   - Genesis v2.8.0-operators Blind Acoustic Operator & GVOX / VoiceLaws Inspector
 *
 * Non-veto rule: none of these lenses modify Core-6 (F1-F6) verdicts or thresholds.
 */

export { resampleMono } from "./resample.mjs";
export { evaluateMimi01 } from "./mimi.mjs";
export { splitCrossBandLr4, measureCrossBandLink1D } from "./cross_band_link.mjs";
export { measureAirCaress1D } from "./air_caress.mjs";
export {
  VOICED_ERB_GRID,
  VOICED_HZ_GRID,
  hzToErbFlight,
  erbToHzFlight,
  jacobiEigenSymmetric,
  computeSvdStatsFromShapeRows,
  computeWeight2DirSharePct,
  extractFlightShapeFromSamples,
  measureVowelSobriety,
  measureFlightVowelSvd,
  measureFlightFromKoeBytes,
} from "./vowel_svd_flight.mjs";
export {
  WORK_SR as LAG_RGB_WORK_SR,
  analyzeLagRgb,
  summarizeLagRgb,
  renderLagPng,
  renderLagSvg,
  formatLagReport,
} from "./lag_rgb.mjs";
export {
  GVOX_MAGIC,
  GVOX_VERSION,
  GVOX_QR_MAX_BYTES,
  GVOX_PREFIX,
  GVOX_ALPHABET,
  isGvoxSpell,
  encodeGvoxSpell,
  decodeGvoxSpell,
  inspectGenesisOperators,
  inspectGenesisArtifact,
  formatGenesisArtifactForLLM,
} from "./genesis_vessel.mjs";

import { evaluateMimi01 } from "./mimi.mjs";
import { measureCrossBandLink1D } from "./cross_band_link.mjs";
import { measureAirCaress1D } from "./air_caress.mjs";
import { measureFlightVowelSvd } from "./vowel_svd_flight.mjs";
import { analyzeLagRgb } from "./lag_rgb.mjs";
import { inspectGenesisOperators } from "./genesis_vessel.mjs";

const round3 = (x) => (Number.isFinite(x) ? Math.round(x * 1000) / 1000 : 0);

export function analyzePhysicalLenses(samples, sampleRate, opts = {}) {
  const mimi = evaluateMimi01(samples, sampleRate, opts.refSamples ?? null);
  const crossBandLink = measureCrossBandLink1D(samples, sampleRate, opts.linkOptions);
  const airCaress = measureAirCaress1D(samples, sampleRate);
  const flightSvd = measureFlightVowelSvd(samples, sampleRate, opts.sobrietyOptions);
  const genesisOperators = inspectGenesisOperators(samples, sampleRate, opts.genesisOptions);
  const lagRgb =
    opts.includeLag === false
      ? null
      : analyzeLagRgb(samples, sampleRate, { skipLinear: true, ...(opts.lagOptions || {}) }).summary;

  return {
    schema: "yata-physical-lenses/1",
    mimi,
    crossBandLink,
    airCaress,
    flightSvd,
    vowelSobriety: flightSvd.sobriety,
    genesisOperators,
    lagRgb,
  };
}

export function comparePhysicalLenses(a, b) {
  if (!a || !b) return null;
  const d = (va, vb) => (Number.isFinite(va) && Number.isFinite(vb) ? round3(vb - va) : 0);
  return {
    mimiEventsDelta: d(a.mimi?.rules?.SOLO?.count, b.mimi?.rules?.SOLO?.count),
    mimiMaxViolationDbDelta: d(a.mimi?.rules?.SOLO?.maxViolationDb, b.mimi?.rules?.SOLO?.maxViolationDb),
    linkDiffCosineDelta: d(a.crossBandLink?.diffCosine, b.crossBandLink?.diffCosine),
    caressScorePctDelta: d(a.airCaress?.caressScorePct, b.airCaress?.caressScorePct),
    tractSvd90Delta: d(a.flightSvd?.tractSvd90, b.flightSvd?.tractSvd90),
    sobrietyScorePctDelta: d(a.vowelSobriety?.sobrietyScorePct, b.vowelSobriety?.sobrietyScorePct),
    condensationSDelta: d(a.genesisOperators?.condensationS, b.genesisOperators?.condensationS),
    alphaDelta: d(a.genesisOperators?.alpha, b.genesisOperators?.alpha),
    lambdaEstDelta: d(a.genesisOperators?.lambdaEst, b.genesisOperators?.lambdaEst),
    glottalCoreAsymDelta:
      a.lagRgb && b.lagRgb ? d(a.lagRgb.glottalCoreAsym, b.lagRgb.glottalCoreAsym) : null,
  };
}

export function formatPhysicalLensesForLLM(lenses) {
  if (!lenses || typeof lenses !== "object") return "";
  const solo = lenses.mimi?.rules?.SOLO || { status: "NO_DATA", count: 0, maxViolationDb: 0, events: [] };
  const link = lenses.crossBandLink || {};
  const car = lenses.airCaress || {};
  const fl = lenses.flightSvd || {};
  const sob = lenses.vowelSobriety || fl.sobriety || {};
  const go = lenses.genesisOperators || {};
  const lag = lenses.lagRgb;

  const evHint =
    solo.events && solo.events.length
      ? ` top=${solo.events[0].peakMs}ms(+${solo.events[0].violationDb}dB)`
      : "";
  const lines = [
    `[PHYSICAL LENSES (non-veto · TTS-LABO & Genesis v2.8)]`,
    `  MIMI 0.1  : ${solo.status} (events=${solo.count}, max=+${solo.maxViolationDb}dB${evHint}) | LINK 01: ${link.status} (diffCos=${link.diffCosine}, mad=${link.balanceMadDb}dB)`,
    `  AIR-CARESS: ${car.caressScorePct}% (jerk=${car.jerkToVelRatio}, click=${car.cochlearClickCrest}, floor=${car.pauseFloorRelDb}dB${car.vacuumPauseFlag ? " [VACUUM]" : ""}${car.electricClickFlag ? " [CLICK]" : ""})`,
    `  FLIGHT SVD: tract90=${fl.tractSvd90} wav90=${fl.svd90} rank=${fl.tractEffectiveRank} w2=${fl.weight2DirSharePct}% | SOBRIETY: ${sob.status} (${sob.sobrietyScorePct}%, comb=${sob.pharyngealCombDb}dB, drift=${sob.plateauDriftDb}dB${sob.flags?.length ? ` [${sob.flags.join(",")}]` : ""})`,
    `  GENESIS OP: alpha=${go.alpha} s=${go.condensationS} lambda=${go.lambdaEst} F=[${(go.formantsHz || []).map((x) => Math.round(x)).join("/")}]Hz flow(slope=${go.flow?.pitchSlopeSt ?? 0}st bow=${go.flow?.pitchBowSt ?? 0}st dA=${go.flow?.alphaDrift ?? 0})`,
  ];
  if (lag) {
    lines.push(
      `  LAG-RGB   : F0=${lag.medianF0Hz}Hz cav=${lag.cavityMedianMs}ms(~${lag.cavityEquivHz}Hz) asymR=${lag.glottalCoreAsym} leakB=${lag.voicedBreathLeak} lung=${lag.lungDropDb}dB${lag.flags?.length ? ` [${lag.flags.join(",")}]` : ""}`
    );
  }
  return lines.join("\n");
}

export function formatPhysicalLensCompareForLLM(cmp) {
  if (!cmp || typeof cmp !== "object") return "";
  const fmtD = (v) => (v === null || v === undefined ? "n/a" : `${v >= 0 ? "+" : ""}${v}`);
  return [
    `[PHYSICAL LENSES DELTA (B - A, non-veto)]`,
    `  MIMI=${fmtD(cmp.mimiEventsDelta)}ev (${fmtD(cmp.mimiMaxViolationDbDelta)}dB) | LINK diffCos=${fmtD(cmp.linkDiffCosineDelta)} | CARESS=${fmtD(cmp.caressScorePctDelta)}%`,
    `  FLIGHT tract90=${fmtD(cmp.tractSvd90Delta)} | SOBRIETY=${fmtD(cmp.sobrietyScorePctDelta)}%`,
    `  GENESIS dAlpha=${fmtD(cmp.alphaDelta)} ds=${fmtD(cmp.condensationSDelta)} dLambda=${fmtD(cmp.lambdaEstDelta)} | LAG asymR=${fmtD(cmp.glottalCoreAsymDelta)}`,
  ].join("\n");
}
