/**
 * src/falsifiers/measure.mjs — Measurement axes (F66–F70)
 *
 * These report changes that peak-picking hid:
 *   F66_VOICE_ATTACK_RISE        — median 10–90% rise, with the single sharpest onset set aside
 *   F67_BURST_VOWEL_HF_CONTRAST  — softest post-burst >3 kHz vs the following vowel (not the later maximum)
 *   F68_NASAL_PEAK_PROMINENCE    — short voiced nasal spike; does not move the F5 tail reference
 *   F69_RESONANCE_PEAK_BAND      — 2.8–3.8 kHz resonance, separate from F31 strain
 *   F70_RESONANCE_DIP_BAND       — 4.7–5.2 kHz resonance dip, separate from F35/F40 tube cues
 *
 * Diagnostic under core_veto. F31, F35, and F40 are not retuned here.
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

export const MEASURE_FALSIFIERS = [
  {
    id: "F66_VOICE_ATTACK_RISE",
    domain: "waveform_dynamics",
    name: "Voice Attack Rise Time (median, sharpest onset set aside)",
    detect(f, override) {
      const voiceAttackMs = num(f.voiceAttackMs, 0);
      const count = num(f.voiceAttackCount, 0);
      const sharpest = num(f.voiceAttackSharpestMs, 0);
      const tSec = num(f.voiceAttackTimeSec, 0);
      const { threshold, opts } = resolveThreshold(override, 0.85);
      const maxRiseMs = num(opts?.maxVoiceAttackMs, 18);
      const minCount = num(opts?.minAttackCount, 2);
      const hasRises = count >= 1 && voiceAttackMs > 0 && num(f.durationSec) >= 0.45;
      const countWeight = minCount > 1 ? Math.min(1, count / minCount) : 1;

      // Higher score = shorter typical rise. 40ms → ~0.8, 95ms → ~0.25; smooth countWeight
      // avoids a 0 → 1 cliff when kept attack count crosses minCount - 1 → minCount.
      const rawScore = hasRises ? clamp01((120 - voiceAttackMs) / 100) * countWeight : 0;
      const score = round3(rawScore);
      const triggered = hasRises && count >= minCount && voiceAttackMs < maxRiseMs && score >= threshold;

      return {
        triggered,
        score,
        threshold,
        evidence: `voiceAttackMs=${voiceAttackMs} (n=${count}, sharpest=${sharpest}ms)`,
        hint: "Read the median rise itself. The single sharpest instant can stay put while the voice attack slows.",
        where: tSec > 0 ? { startSec: tSec } : undefined,
      };
    },
  },
  {
    id: "F67_BURST_VOWEL_HF_CONTRAST",
    domain: "aggression",
    name: "Post-Burst Highs vs Following Vowel (>3 kHz, softest burst)",
    detect(f, override) {
      const deltaDb = num(f.burstVowelHfDeltaDb, 0);
      const count = num(f.burstVowelHfCount, 0);
      const tSec = num(f.burstVowelHfTimeSec, 0);
      const { threshold, isNumericOverride, opts } = resolveThreshold(override, 0.2);
      const minDelta = num(opts?.minBurstVowelHfDeltaDb, 18);
      const eligible =
        count >= 1 &&
        num(f.voicedRatio) >= 0.15 &&
        num(f.durationSec) >= 0.35 &&
        num(f.activeFrameCount) >= 8;

      // Slope stays open well above speech-like contrasts: a 20 dB softer burst
      // moves the score by ~0.13 even when the vowel has almost no energy above 3 kHz.
      const score = eligible ? round3(clamp01((deltaDb + 12) / 150)) : 0;
      const triggered = isNumericOverride
        ? eligible && score >= threshold
        : eligible && deltaDb >= minDelta && score >= threshold;

      return {
        triggered,
        score,
        threshold,
        evidence: `softestBurstMinusVowel=${deltaDb}dB >3kHz (bursts=${count})`,
        hint: "Compare each burst's energy above 3 kHz with the vowel that follows it. A later boundary peak must not replace a softer burst.",
        where: tSec > 0 ? { startSec: tSec, freqHz: 3000 } : { freqHz: 3000 },
      };
    },
  },
  {
    id: "F68_NASAL_PEAK_PROMINENCE",
    domain: "waveform_dynamics",
    name: "Short Voiced Nasal Peak Prominence",
    detect(f, override) {
      const promDb = num(f.nasalPeakPromDb, 0);
      const count = num(f.nasalPeakCount, 0);
      const tSec = num(f.nasalPeakTimeSec, 0);
      const { threshold, opts } = resolveThreshold(override, 0.72);
      const minProm = num(opts?.minNasalPeakPromDb, 11);
      const eligible = count >= 1 && num(f.voicedRatio) >= 0.2 && num(f.durationSec) >= 0.3;

      const score = eligible ? round3(clamp01((promDb - 1) / 12)) : 0;
      const triggered = eligible && promDb >= minProm && score >= threshold;

      return {
        triggered,
        score,
        threshold,
        evidence: `nasalPeakProm=${promDb}dB (shortVoicedPeaks=${count})`,
        hint: "A short の/ね spike can be smoothed on its own. That must not move the tail reference or turn the ending into a new chop.",
        where: tSec > 0 ? { startSec: tSec } : undefined,
      };
    },
  },
  {
    id: "F69_RESONANCE_PEAK_BAND",
    domain: "spectral_resonance",
    name: "Resonance Peak (2.8–3.8 kHz)",
    detect(f, override) {
      const relDb = num(f.resPeakRelDb, -40);
      const promDb = num(f.resPeakPromDb, 0);
      const { threshold, opts } = resolveThreshold(override, 0.75);
      const minRel = num(opts?.minResPeakRelDb, 6);
      const eligible =
        num(f.voicedRatio) >= 0.35 &&
        num(f.durationSec) >= 0.4 &&
        num(f.activeFrameCount) >= 12 &&
        Number.isFinite(f.resPeakRelDb);

      // +16 dB in this band moves the score by ~0.53, whether or not F31 also fires.
      const score = eligible ? round3(clamp01((relDb + 18) / 30)) : 0;
      const triggered = eligible && relDb >= minRel && score >= threshold;

      return {
        triggered,
        score,
        threshold,
        evidence: `resPeak2.8-3.8kHz=${relDb}dB vs 0.5-1.5kHz (shoulderProm=${promDb}dB)`,
        hint: "Report this band as a resonance peak. Leave F31 (strain) as it is; only a listening check can say whether that peak is too strong.",
        where: { freqHz: 3300 },
      };
    },
  },
  {
    id: "F70_RESONANCE_DIP_BAND",
    domain: "spectral_resonance",
    name: "Resonance Dip (4.7–5.2 kHz)",
    detect(f, override) {
      const depthDb = num(f.resDipDepthDb, 0);
      const relDb = num(f.resDipRelDb, -40);
      const { threshold, opts } = resolveThreshold(override, 0.7);
      const minDepth = num(opts?.minResDipDepthDb, 10);
      const eligible =
        num(f.voicedRatio) >= 0.35 &&
        num(f.durationSec) >= 0.4 &&
        num(f.activeFrameCount) >= 12 &&
        Number.isFinite(f.resDipDepthDb);

      // A 10 dB deeper notch moves the score by 0.5, separate from F35/F40.
      const score = eligible ? round3(clamp01((depthDb + 4) / 20)) : 0;
      const triggered = eligible && depthDb >= minDepth && score >= threshold;

      return {
        triggered,
        score,
        threshold,
        evidence: `resDip4.7-5.2kHz depth=${depthDb}dB (rel=${relDb}dB vs 0.5-1.5kHz)`,
        hint: "Report this notch as a resonance dip. Do not retune F35 or F40 from it.",
        where: { freqHz: 4950 },
      };
    },
  },
];
