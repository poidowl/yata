/**
 * src/falsifiers/legato.mjs — Legato & Continuity Mirror Axes (F71–F74)
 *
 * Distributional mirrors for inter-phoneme legato and source-driven flow
 * (diagnostic under core_veto; F1–F6 remain the sole veto core):
 *   F71_PHONEME_SEAM_STEP       — P85 & count of formant+level steps across all contiguous voiced pairs
 *   F72_CV_HANDOFF_DISTRIBUTION — P75 & rough count of >3 kHz + tilt + level shock across all C↔V handoffs & devoiced bursts
 *   F73_SONORANT_GATE_CLIFF     — P85 & cliff count of 20 ms oral (0.8–3.2 kHz) vs murmur (0.18–0.55 kHz) gate steps in voiced spans
 *   F74_POST_AGC_GAIN_SWAY      — Prosodic F0–intensity slope deficit & 40 ms effort-opposing gain sway (Titze 1989 invariance)
 *
 * Thresholds are derived from physiological vocal-tract inertia (Perkell 1969; Stevens 1998),
 * velopharyngeal port timing (Dang, Honda & Suzuki 1994), and subglottal effort-intensity
 * coupling (Titze 1989; Fant 1995), never fit to a single synthesizer's baseline.
 *
 * Zero external dependencies. Pure ES Module.
 */

function num(v, fallback = 0) {
  return Number.isFinite(v) ? v : fallback;
}

function clamp01(x) {
  if (!Number.isFinite(x)) return 0;
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

function round3(x) {
  return Math.round(clamp01(x) * 1000) / 1000;
}

function resolveThreshold(override, defaultThreshold = 0.5) {
  if (typeof override === "number" && Number.isFinite(override)) {
    return { threshold: override, isNumericOverride: true, opts: null };
  }
  if (override && typeof override === "object") {
    const t =
      typeof override.threshold === "number" && Number.isFinite(override.threshold)
        ? override.threshold
        : defaultThreshold;
    return { threshold: t, isNumericOverride: false, opts: override };
  }
  return { threshold: defaultThreshold, isNumericOverride: false, opts: null };
}

export const LEGATO_FALSIFIERS = [
  {
    id: "F71_PHONEME_SEAM_STEP",
    domain: "prosody_rhythm",
    name: "Voiced Inter-Phoneme Formant & Envelope Seam Step Distribution",
    detect(f, override) {
      const p85Db = num(f.seamStepP85Db, 0);
      const medDb = num(f.seamStepMedDb, 0);
      const jumpCount = num(f.seamStepCount, 0);
      const pairCount = num(f.seamPairCount, 0);
      const tSec = num(f.seamWorstTimeSec, 0);
      const speechMod = num(f.activeMpsSpeech4_16, num(f.mpsSpeech4_16, 0));
      const { threshold, isNumericOverride, opts } = resolveThreshold(override, 0.5);
      const minP85 = num(opts?.minSeamStepP85Db, 4.1);
      const minJumps = num(opts?.minSeamStepCount, 3);

      // Requires multi-frame modulated voicing (excludes steady chimes/hums while inspecting full voiced transition distribution)
      const eligible =
        pairCount >= 18 &&
        num(f.durationSec) >= 0.75 &&
        num(f.voicedRatio) >= 0.35 &&
        speechMod >= 0.01;

      // Physiological tongue-body inertia keeps P85 gain-normalized F1-F3 + level step <= ~2.8 dB / 10ms;
      // staircase posture switching or abrupt constriction gates push P85 above 3.6 dB.
      const score = eligible ? round3(clamp01((p85Db - 2.5) / 3.2)) : 0;
      const triggered = isNumericOverride
        ? eligible && score >= threshold
        : eligible && p85Db >= minP85 && jumpCount >= minJumps && score >= threshold;

      return {
        triggered,
        score,
        threshold,
        evidence: `seamStepP85=${p85Db}dB/10ms (med=${medDb}dB, jumps=${jumpCount}/${pairCount})`,
        hint: "Glide formant postures and vocal-tract areas continuously across phoneme boundaries instead of switching targets in steps.",
        where: tSec > 0 ? { startSec: tSec } : undefined,
      };
    },
  },
  {
    id: "F72_CV_HANDOFF_DISTRIBUTION",
    domain: "waveform_dynamics",
    name: "Consonant-to-Vowel Handoff Shock Distribution (P75 across all boundaries)",
    detect(f, override) {
      const p75Db = num(f.cvHandoffP75Db, 0);
      const medDb = num(f.cvHandoffMedDb, 0);
      const count = num(f.cvHandoffCount, 0);
      const roughCount = num(f.cvHandoffRoughCount, 0);
      const tSec = num(f.cvHandoffWorstTimeSec, 0);
      const { threshold, isNumericOverride, opts } = resolveThreshold(override, 0.5);
      const minP75 = num(opts?.minCvHandoffP75Db, 9.5);
      const minRough = num(opts?.minCvHandoffRoughCount, 2);

      const eligible =
        count >= 2 &&
        num(f.durationSec) >= 0.5 &&
        num(f.voicedRatio) >= 0.2 &&
        num(f.activeFrameCount) >= 12;

      // Evaluates the 75th percentile across ALL obstruent bursts, devoiced morae, and C->V boundaries
      // so one soft fricative cannot hide sharp bursts on other stops (unlike single-minimum F67).
      const score = eligible ? round3(clamp01((p75Db - 2.5) / 14.0)) : 0;
      const triggered = isNumericOverride
        ? eligible && score >= threshold
        : eligible && p75Db >= minP75 && roughCount >= minRough && score >= threshold;

      return {
        triggered,
        score,
        threshold,
        evidence: `cvHandoffP75=${p75Db}dB (med=${medDb}dB, rough=${roughCount}/${count})`,
        hint: "Cushion stop bursts and overlap VOT aspiration smoothly into the vowel across every C->V handoff, not just the softest one.",
        where: tSec > 0 ? { startSec: tSec, freqHz: 3000 } : { freqHz: 3000 },
      };
    },
  },
  {
    id: "F73_SONORANT_GATE_CLIFF",
    domain: "spectral_resonance",
    name: "Voiced Sonorant Oral-to-Murmur Gate Cliff Distribution",
    detect(f, override) {
      const p85Db = num(f.sonorantGateP85Db, 0);
      const medDb = num(f.sonorantGateMedDb, 0);
      const cliffCount = num(f.sonorantCliffCount, 0);
      const spanCount = num(f.sonorantFrameCount, 0);
      const tSec = num(f.sonorantWorstTimeSec, 0);
      const speechMod = num(f.activeMpsSpeech4_16, num(f.mpsSpeech4_16, 0));
      const { threshold, isNumericOverride, opts } = resolveThreshold(override, 0.5);
      const minP85 = num(opts?.minSonorantGateP85Db, 8.2);
      const minCliffs = num(opts?.minSonorantCliffCount, 2);

      const eligible =
        spanCount >= 16 &&
        num(f.durationSec) >= 0.75 &&
        num(f.voicedRatio) >= 0.35 &&
        speechMod >= 0.01;

      // Physiological velopharyngeal & apical gestures glide over 50–90 ms (Dang, Honda & Suzuki 1994);
      // binary oral closure or velar gate switching creates >7.2 dB / 20ms oral-to-murmur cliffs even without upward RMS spikes.
      const score = eligible ? round3(clamp01((p85Db - 4.2) / 8.0)) : 0;
      const triggered = isNumericOverride
        ? eligible && score >= threshold
        : eligible && p85Db >= minP85 && cliffCount >= minCliffs && score >= threshold;

      return {
        triggered,
        score,
        threshold,
        evidence: `sonorantGateP85=${p85Db}dB/20ms (med=${medDb}dB, cliffs=${cliffCount})`,
        hint: "Introduce anticipatory/carryover velar nasalization and gradual oral release on nasals/taps (の/ね/ん/ま/ら) so 0.8–3.2 kHz formants do not black out abruptly.",
        where: tSec > 0 ? { startSec: tSec, freqHz: 1400 } : { freqHz: 1400 },
      };
    },
  },
  {
    id: "F74_POST_AGC_GAIN_SWAY",
    domain: "calculated_artifice",
    name: "Post-Hoc AGC / Effort-Loudness Decoupling Sway",
    detect(f, override) {
      const slope = num(f.agcEffortSlopeDbPerSt, 1.5);
      const opposeRate = num(f.agcOpposeRatio, 0);
      const swayP80 = num(f.agcSwayP80Db, 0);
      const f0Std = num(f.agcVoicedF0StdSemi, 0);
      const vCount = num(f.agcVoicedFrameCount, 0);
      const tSec = num(f.agcWorstTimeSec, 0);
      const speechMod = num(f.activeMpsSpeech4_16, num(f.mpsSpeech4_16, 0));
      const { threshold, isNumericOverride, opts } = resolveThreshold(override, 0.5);
      const maxSlope = num(opts?.maxEffortSlopeDbPerSt, 1.05);
      const minOppose = num(opts?.minAgcOpposeRatio, 0.38);

      // Requires multi-syllable prosodic pitch excursion (f0Std >= 1.05 st) to separate source-driven
      // loudness (Titze 1989: ~1.3–2.2 dB/st) from post-waveguide scalar AGC leveling/pumping.
      const eligible =
        vCount >= 30 &&
        f0Std >= 1.05 &&
        num(f.durationSec) >= 1.0 &&
        num(f.voicedRatio) >= 0.4 &&
        speechMod >= 0.01;

      let score = 0;
      if (eligible) {
        const sSlope = clamp01((1.35 - slope) / 1.1);
        const sOppose = clamp01((opposeRate - 0.24) / 0.32);
        const sSway = clamp01((swayP80 - 1.6) / 3.2);
        score = round3(0.55 * sSlope + 0.30 * sOppose + 0.15 * sSway);
      }
      const triggered = isNumericOverride
        ? eligible && score >= threshold
        : eligible && (slope <= maxSlope || opposeRate >= minOppose) && score >= threshold;

      return {
        triggered,
        score,
        threshold,
        evidence: `effortSlope=${slope}dB/st, opposeRatio=${opposeRate}, swayP80=${swayP80}dB (f0Std=${f0Std}st)`,
        hint: "Let phrase and accent loudness arise from subglottal pressure (co-moving with F0 and spectral tilt) rather than post-hoc sliding-RMS AGC.",
        where: tSec > 0 ? { startSec: tSec } : undefined,
      };
    },
  },
];
