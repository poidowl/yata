/**
 * src/report.mjs — Multidimensional Unkawaii Report & Token-Efficient LLM Formatter
 *
 * Exports:
 *   - analyzeSamples(samples, sampleRate, options = {})
 *   - compareReports(reportA, reportB)  (ID-safe lookup)
 *   - formatForLLM(report, opts = { verbose: false })
 *   - formatCompareForLLM(cmp, opts = { verbose: false })
 *
 * Zero external dependencies. Pure ES Module.
 */

import { extractFeatures, extractAudioProfile } from "./features.mjs";
import { ORIGINAL_6_FALSIFIERS, DEFAULT_FALSIFIERS } from "./falsifiers/index.mjs";
import { QUARANTINED, TOKIKO_DERIVED, GATE_SET, IMPROVEMENT_EXCLUDED_IDS } from "./falsifiers/gate.mjs";
import { analyzePhysicalLenses, comparePhysicalLenses } from "./lenses/index.mjs";

const CORE_FALSIFIER_IDS = new Set(ORIGINAL_6_FALSIFIERS.map((f) => f.id));

function clamp01(x) {
  if (!Number.isFinite(x)) return 0;
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

function round3(x) {
  return Math.round(clamp01(x) * 1000) / 1000;
}

function formatWhere(where) {
  if (!where || typeof where !== "object") return "";
  const parts = [];
  if (Number.isFinite(where.startSec) && Number.isFinite(where.endSec)) {
    parts.push(`${where.startSec}..${where.endSec}s`);
  } else if (Number.isFinite(where.startSec)) {
    parts.push(`@${where.startSec}s`);
  }
  if (Number.isFinite(where.freqHz) && where.freqHz > 0) {
    parts.push(`${Math.round(where.freqHz)}Hz`);
  }
  return parts.length ? ` [${parts.join(", ")}]` : "";
}

const GLOBAL_PRECEDENT_SCOPES = new Set(["general_audio", "global", "all", "*"]);

function matchesPrecedentScope(precScope, activeScope) {
  if (!precScope || typeof precScope !== "string") return true;
  const pNorm = precScope.trim().toLowerCase();
  if (GLOBAL_PRECEDENT_SCOPES.has(pNorm)) return true;
  if (!activeScope || typeof activeScope !== "string") return false;
  return activeScope.trim().toLowerCase() === pNorm;
}

function formatPrecedentTag(prec) {
  if (!prec || typeof prec !== "object") return "";
  const status = String(prec.status || "").toLowerCase();
  const scope = typeof prec.scope === "string" && prec.scope.trim() ? prec.scope.trim() : null;
  const commit =
    typeof prec.testedCommit === "string" && prec.testedCommit.trim()
      ? prec.testedCommit.trim()
      : null;
  const ctx =
    scope && !GLOBAL_PRECEDENT_SCOPES.has(scope.toLowerCase())
      ? commit
        ? ` @ ${scope} (${commit})`
        : ` @ ${scope}`
      : commit
        ? ` (${commit})`
        : "";

  if (status === "ear_overruled") {
    const v = prec.votes;
    if (v && Number.isFinite(v.original)) {
      const against =
        (Number.isFinite(v.damped) ? v.damped : 0) + (Number.isFinite(v.flat) ? v.flat : 0);
      return `[EAR-OVERRULED ${v.original}-${against}${ctx}]`;
    }
    return `[EAR-OVERRULED${ctx}]`;
  }
  if (status === "orthogonal") return `[ORTHOGONAL${ctx}]`;
  if (status === "ear_tie_observed") return `[EAR-TIE${ctx}]`;
  return status ? `[EAR:${status.toUpperCase()}${ctx}]` : "";
}

/**
 * Annotate a report with recorded human ear-judge precedents (non-mutating).
 * Scoped precedents (e.g. `tokiko_japanese_speech`) only apply when `opts.scope`
 * matches `prec.scope`, while `general_audio`/`global` precedents always apply.
 *
 * @param {object} report
 * @param {object|null} precedents - Loaded via loadEarPrecedents or plain { precedents: { [id]: {...} } } / { [id]: {...} }
 * @param {{ scope?: string | null }} [opts={}]
 * @returns {object}
 */
export function applyEarPrecedents(report, precedents, opts = {}) {
  if (!report || !precedents || typeof precedents !== "object") return report;
  const map =
    precedents.precedents && typeof precedents.precedents === "object"
      ? precedents.precedents
      : precedents;
  const activeScope = typeof opts?.scope === "string" && opts.scope.trim() ? opts.scope.trim() : null;

  const falsifiers = Array.isArray(report.falsifiers)
    ? report.falsifiers.map((dim) => {
        const prec = Object.prototype.hasOwnProperty.call(map, dim.id) ? map[dim.id] : null;
        if (!prec || typeof prec !== "object") return dim;
        if (!matchesPrecedentScope(prec.scope, activeScope)) return dim;
        const tag = formatPrecedentTag(prec);
        return {
          ...dim,
          earPrecedent: {
            status: prec.status ?? "unknown",
            judge: prec.judge ?? null,
            votes: prec.votes ?? null,
            exactAllOriginalProb: prec.exactAllOriginalProb ?? null,
            scope: prec.scope ?? null,
            testedCommit: prec.testedCommit ?? null,
            condition: prec.condition ?? null,
            note: prec.note ?? "",
            tag,
          },
          earPrecedentTag: tag,
        };
      })
    : [];

  return {
    ...report,
    earPrecedentsApplied: true,
    earPrecedentsScope: activeScope,
    falsifiers,
  };
}

/**
 * Analyze raw audio samples across all configured falsifiers.
 *
 * @param {Float32Array|ArrayLike<number>} samples
 * @param {number} sampleRate
 * @param {{
 *   label?: string,
 *   falsifiers?: readonly Array<object>,
 *   channels?: Float32Array[],
 *   includeProfile?: boolean,
 *   thresholds?: Record<string, number | Record<string, number>>,
 *   policy?: "core_veto" | "veto_all" | "shelf_veto",
 *   contestedIds?: Iterable<string>,
 *   precedents?: object,
 *   scope?: string | null
 * }} [options={}]
 */
export function analyzeSamples(samples, sampleRate, options = {}) {
  const label = options.label || "untitled";
  const falsifiers = options.falsifiers || DEFAULT_FALSIFIERS;
  const policy =
    options.policy === "veto_all" || options.policy === "shelf_veto" || options.policy === "core_veto"
      ? options.policy
      : "core_veto";
  const contestedSet =
    policy === "shelf_veto" && options.contestedIds
      ? options.contestedIds instanceof Set
        ? options.contestedIds
        : new Set(Array.from(options.contestedIds))
      : null;
  const featOpts = options.channels ? { channels: options.channels } : {};
  const features = extractFeatures(samples, sampleRate, featOpts);
  const thresholds = options.thresholds && typeof options.thresholds === "object" ? options.thresholds : null;

  const results = falsifiers.map((fn) => {
    const override =
      thresholds && Object.prototype.hasOwnProperty.call(thresholds, fn.id)
        ? thresholds[fn.id]
        : undefined;
    const out = fn.detect(features, override) || {};
    const isTriggered = Boolean(out.triggered);
    const isObserved = out.observed !== false;
    const entry = {
      id: fn.id,
      domain: fn.domain,
      name: fn.name,
      triggered: isTriggered,
      observed: isObserved,
      observability: isObserved ? "observed" : "unobservable",
      score: round3(out.score),
      threshold: Number.isFinite(out.threshold) ? out.threshold : 0.5,
      evidence: typeof out.evidence === "string" ? out.evidence : "",
      hint: typeof out.hint === "string" ? out.hint : "",
    };
    if (isTriggered) {
      if (policy === "core_veto" && !CORE_FALSIFIER_IDS.has(fn.id)) {
        entry.diagnostic = true;
      } else if (policy === "shelf_veto" && contestedSet && contestedSet.has(fn.id)) {
        entry.diagnostic = true;
        entry.contested = true;
      }
    }
    if (out.where && typeof out.where === "object") {
      entry.where = out.where;
    }
    // Real-voice gate tags (bench/real_voice_gate.mjs). Never change the verdict.
    const q = !CORE_FALSIFIER_IDS.has(fn.id) && QUARANTINED[fn.id];
    const t = !CORE_FALSIFIER_IDS.has(fn.id) && TOKIKO_DERIVED[fn.id];
    if (q) entry.gate = { tag: "quarantined", note: `fires on ${q.gateFires}/${q.gateN} benign PD/CC0 real clips` };
    else if (t) entry.gate = { tag: "tokiko_derived", note: `${t.gateFires ?? 0}/${t.gateN} real clips vs ${t.tokikoFires}/${t.tokikoN} tokiko: measures tokiko-ness, not real-voice distance` };
    return entry;
  });

  const vetoTriggered = results.filter((r) => r.triggered && !r.diagnostic);
  const diagnosticTriggered = results.filter((r) => r.triggered && r.diagnostic);
  const survived = vetoTriggered.length === 0;
  // Text summaries: quarantined diagnostics hidden, at most 3 IDs (top score), rest counted.
  const isHidden = (r) => r.diagnostic && r.gate?.tag === "quarantined";
  const quarantinedCount = diagnosticTriggered.filter(isHidden).length;
  const diagShort = (list) => {
    const vis = list.filter((r) => !isHidden(r)).sort((a, b) => b.score - a.score);
    const more = vis.length > 3 ? ` +${vis.length - 3} more` : "";
    const q = quarantinedCount ? ` (+${quarantinedCount} quarantined hidden)` : "";
    return `${vis.slice(0, 3).map((t) => t.id).join(", ") || "-"}${more}${q}`;
  };

  let mirrorSummary;
  if (policy === "core_veto") {
    if (survived && diagnosticTriggered.length === 0) {
      mirrorSummary =
        "Mirror clear: failed to detect any 'do-not-want-to-be-with' signature across all dimensions.";
    } else if (survived) {
      mirrorSummary = `Mirror clear (core_veto): no core veto triggered; ${diagnosticTriggered.length} diagnostic note(s): ${diagShort(diagnosticTriggered)}.`;
    } else {
      mirrorSummary = `Mirror reflects (core_veto): ${vetoTriggered.map((t) => `${t.id} (${t.name})`).join("; ")}.`;
    }
  } else if (policy === "shelf_veto") {
    if (survived && diagnosticTriggered.length === 0) {
      mirrorSummary =
        "Mirror clear: failed to detect any 'do-not-want-to-be-with' signature across all dimensions.";
    } else if (survived) {
      mirrorSummary = `Mirror clear (shelf_veto): no non-contested veto triggered; ${diagnosticTriggered.length} contested diagnostic note(s): ${diagShort(diagnosticTriggered)}.`;
    } else {
      mirrorSummary = `Mirror reflects (shelf_veto): ${vetoTriggered.map((t) => `${t.id} (${t.name})`).join("; ")}.`;
    }
  } else {
    mirrorSummary = survived
      ? "Mirror clear: failed to detect any 'do-not-want-to-be-with' signature across all dimensions."
      : `Mirror reflects: ${vetoTriggered.map((t) => `${t.id} (${t.name})`).join("; ")}.`;
  }

  let report = {
    schema: "unkawaii_report/v0.2",
    label,
    policy,
    verdict: survived ? "SURVIVED_KAWAII_CANDIDATE" : "REJECTED_UNKAWAII",
    triggeredCount: vetoTriggered.length,
    diagnosticCount: diagnosticTriggered.length,
    quarantinedCount,
    gateSet: GATE_SET,
    totalFalsifiers: results.length,
    mirrorSummary,
    features,
    falsifiers: results,
  };

  if (options.includeProfile) {
    report.profile = extractAudioProfile(samples, sampleRate, featOpts);
  }

  if (options.includeLenses) {
    report.lenses = analyzePhysicalLenses(samples, sampleRate, options.lensOptions);
  }

  if (options.precedents) {
    report = applyEarPrecedents(report, options.precedents, { scope: options.scope ?? null });
  }

  return report;
}

/**
 * ID-safe comparison between two reports (handles different ordering or subsets of falsifiers).
 *
 * @param {object} reportA
 * @param {object} reportB
 */
export function compareReports(reportA, reportB) {
  const listA = Array.isArray(reportA?.falsifiers) ? reportA.falsifiers : [];
  const listB = Array.isArray(reportB?.falsifiers) ? reportB.falsifiers : [];

  const mapA = new Map();
  for (const fa of listA) mapA.set(fa.id, fa);

  const mapB = new Map();
  for (const fb of listB) mapB.set(fb.id, fb);

  const orderedIds = [];
  const seen = new Set();
  for (const fa of listA) {
    if (!seen.has(fa.id)) {
      seen.add(fa.id);
      orderedIds.push(fa.id);
    }
  }
  for (const fb of listB) {
    if (!seen.has(fb.id)) {
      seen.add(fb.id);
      orderedIds.push(fb.id);
    }
  }

  const deltas = orderedIds.map((id) => {
    const fa = mapA.get(id) || null;
    const fb = mapB.get(id) || null;
    return {
      id,
      name: fa ? fa.name : fb.name,
      domain: fa ? fa.domain : fb.domain,
      aScore: fa ? fa.score : null,
      bScore: fb ? fb.score : null,
      deltaBMinusA: fa && fb ? +(fb.score - fa.score).toFixed(3) : null,
      aTriggered: fa ? fa.triggered : null,
      bTriggered: fb ? fb.triggered : null,
    };
  });

  const aSan = Number.isFinite(reportA?.features?.sanitizationScore)
    ? clamp01(reportA.features.sanitizationScore)
    : 0;
  const bSan = Number.isFinite(reportB?.features?.sanitizationScore)
    ? clamp01(reportB.features.sanitizationScore)
    : 0;
  const sanitizationDelta = Math.round((bSan - aSan) * 1000) / 1000;
  const overSanitizationWarning =
    sanitizationDelta >= 0.15 && bSan >= 0.45
      ? `OVER-SANITIZATION WARNING: B is more sanitized (+${sanitizationDelta.toFixed(2)}) than A — check if polishing killed living charm!`
      : null;

  const cmp = {
    schema: "unkawaii_compare/v0.2",
    a: {
      label: reportA?.label ?? "A",
      verdict: reportA?.verdict ?? "UNKNOWN",
      triggeredCount: reportA?.triggeredCount ?? 0,
      totalFalsifiers: reportA?.totalFalsifiers ?? listA.length,
      sanitizationScore: round3(aSan),
    },
    b: {
      label: reportB?.label ?? "B",
      verdict: reportB?.verdict ?? "UNKNOWN",
      triggeredCount: reportB?.triggeredCount ?? 0,
      totalFalsifiers: reportB?.totalFalsifiers ?? listB.length,
      sanitizationScore: round3(bSan),
    },
    sanitizationDelta,
    overSanitizationWarning,
    deltas,
  };
  if (reportA?.lenses && reportB?.lenses) {
    cmp.lensComparison = comparePhysicalLenses(reportA.lenses, reportB.lenses);
  }
  return cmp;
}

/**
 * Token-efficient LLM report formatter.
 * By default (`verbose: false`), emits a compact triggered-first summary.
 * When `verbose: true`, emits all dimensions.
 *
 * @param {object} report
 * @param {{ verbose?: boolean }} [opts={ verbose: false }]
 */
export function formatForLLM(report, opts = { verbose: false }) {
  const verbose = Boolean(opts?.verbose);
  const f = report.features || {};
  const policy = report.policy || "core_veto";
  const diagCount = Number.isFinite(report.diagnosticCount) ? report.diagnosticCount : 0;
  const lines = [
    `[UNKAWAII REPORT] ${report.label}`,
    `VERDICT: ${report.verdict} [policy=${policy}] (${report.triggeredCount}/${report.totalFalsifiers} veto, ${diagCount} diagnostic)`,
    `MIRROR: ${report.mirrorSummary}`,
    `OBSERVABLES: dur=${f.durationSec}s | atk=${f.maxAttackSlope} | hf=${f.meanHfRatio} | voiced=${f.voicedRatio} | f0=${f.medianF0 ?? 0}Hz | hnr=${f.meanVoicedHnrDb ?? 0}dB | rough=${f.meanRoughness ?? 0} | tail=${f.tailDecaySec}s`,
  ];

  const all = Array.isArray(report.falsifiers) ? report.falsifiers : [];

  if (verbose) {
    lines.push("DIMENSIONS:");
    for (const dim of all) {
      const mark = dim.triggered
        ? dim.contested
          ? "CONTESTED"
          : dim.diagnostic
            ? "DIAG     "
            : "VETO     "
        : dim.observed === false
          ? "UNOBSERVED"
          : "clear    ";
      const precTag = (dim.earPrecedentTag ? ` ${dim.earPrecedentTag}` : "") + (dim.gate ? ` [${dim.gate.tag.toUpperCase()}]` : "");
      lines.push(
        `  - [${mark}] ${dim.id}${precTag}${formatWhere(dim.where)} (score=${dim.score}, thr=${dim.threshold}) | ${dim.evidence}`
      );
      if (dim.triggered && dim.hint) {
        lines.push(`      hint: ${dim.hint}`);
      }
    }
    return lines.join("\n");
  }

  // Compact triggered-first summary
  const vetoTriggered = all.filter((d) => d.triggered && !d.diagnostic).sort((a, b) => b.score - a.score);
  const diagAll = all.filter((d) => d.triggered && d.diagnostic).sort((a, b) => b.score - a.score);
  const diagHidden = diagAll.filter((d) => d.gate?.tag === "quarantined").length;
  const diagTriggered = diagAll.filter((d) => d.gate?.tag !== "quarantined");
  const unobservedDims = all.filter((d) => !d.triggered && d.observed === false);
  const clearCount = all.length - vetoTriggered.length - diagAll.length - unobservedDims.length;

  if (vetoTriggered.length === 0 && diagAll.length === 0) {
    lines.push(`VETO: none (${clearCount}/${all.length} dimensions clear)`);
    const nearMiss = all
      .filter((d) => d.score > 0 && d.observed !== false)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);
    if (nearMiss.length > 0) {
      lines.push(
        `NEAREST: ${nearMiss.map((d) => `${d.id}=${d.score}/${d.threshold}`).join(" | ")}`
      );
    }
  } else {
    if (vetoTriggered.length > 0) {
      lines.push(`VETO (${vetoTriggered.length}):`);
      for (const dim of vetoTriggered) {
        const precTag = dim.earPrecedentTag ? ` ${dim.earPrecedentTag}` : "";
        lines.push(
          `  - ${dim.id}${precTag}${formatWhere(dim.where)} (score=${dim.score}, thr=${dim.threshold}) | ${dim.evidence}`
        );
        if (dim.hint) {
          lines.push(`      hint: ${dim.hint}`);
        }
      }
    } else {
      lines.push(`VETO: none (${policy} clear)`);
    }
    if (diagTriggered.length > 0) {
      const diagLabel = policy === "shelf_veto" ? "contested/non-veto" : "non-veto toolbox";
      lines.push(`DIAGNOSTIC (${diagAll.length} ${diagLabel}; top ${Math.min(3, diagTriggered.length)} shown):`);
      for (const dim of diagTriggered.slice(0, 3)) {
        const tag = (dim.contested ? " [CONTESTED]" : "") + (dim.gate?.tag === "tokiko_derived" ? " [TOKIKO-DERIVED]" : "");
        const precTag = dim.earPrecedentTag ? ` ${dim.earPrecedentTag}` : "";
        lines.push(
          `  - ${dim.id}${tag}${precTag}${formatWhere(dim.where)} (score=${dim.score}, thr=${dim.threshold}) | ${dim.evidence}`
        );
      }
      if (diagTriggered.length > 3) lines.push(`  ... +${diagTriggered.length - 3} more`);
    }
    if (diagHidden) lines.push(`QUARANTINED: ${diagHidden} hidden (fire on benign real voices; see json .gate)`);
    lines.push(`CLEAR: ${clearCount}/${all.length} dimensions clear (pass { verbose: true } for full dump)`);
  }

  if (unobservedDims.length > 0) {
    lines.push(
      `UNOBSERVED (${unobservedDims.length}): ${unobservedDims.map((d) => `${d.id} (${d.evidence})`).join(" | ")}`
    );
  }

  return lines.join("\n");
}

const IMPROVEMENT_EXCLUDED_ID_SET = new Set(IMPROVEMENT_EXCLUDED_IDS);

function improvementExclusionTag(delta) {
  if (!delta || !IMPROVEMENT_EXCLUDED_ID_SET.has(delta.id)) return "";
  const cleared = Boolean(delta.aTriggered) && delta.bTriggered === false;
  const softer = delta.deltaBMinusA !== null && delta.deltaBMinusA < 0;
  if (!cleared && !softer) return "";
  return " [excluded from improvement evidence; tokiko-derived]";
}

/**
 * Token-efficient LLM comparison formatter.
 *
 * @param {object} cmp
 * @param {{ verbose?: boolean }} [opts={ verbose: false }]
 */
export function formatCompareForLLM(cmp, opts = { verbose: false }) {
  const verbose = Boolean(opts?.verbose);
  const lines = [
    `[UNKAWAII COMPARE] A="${cmp.a.label}" vs B="${cmp.b.label}"`,
    `A: ${cmp.a.verdict} (${cmp.a.triggeredCount} triggered)`,
    `B: ${cmp.b.verdict} (${cmp.b.triggeredCount} triggered)`,
  ];
  if (cmp.overSanitizationWarning) {
    lines.push(cmp.overSanitizationWarning);
  }
  lines.push(`DELTAS (B - A; positive = B is MORE unkawaii on that axis):`);

  const deltas = Array.isArray(cmp.deltas) ? cmp.deltas : [];
  if (verbose) {
    for (const d of deltas) {
      const sign = d.deltaBMinusA !== null && d.deltaBMinusA > 0 ? "+" : "";
      const deltaStr = d.deltaBMinusA !== null ? `${sign}${d.deltaBMinusA}` : "n/a";
      lines.push(
        `  - ${d.id}: A=${d.aScore ?? "n/a"}${d.aTriggered ? "*" : ""} -> B=${d.bScore ?? "n/a"}${d.bTriggered ? "*" : ""} (${deltaStr})${improvementExclusionTag(d)}`
      );
    }
    return lines.join("\n");
  }

  const notable = deltas
    .filter(
      (d) =>
        d.aTriggered !== d.bTriggered ||
        (d.deltaBMinusA !== null && Math.abs(d.deltaBMinusA) >= 0.05) ||
        d.deltaBMinusA === null
    )
    .sort((a, b) => Math.abs(b.deltaBMinusA ?? 0) - Math.abs(a.deltaBMinusA ?? 0));

  if (notable.length === 0) {
    lines.push(`  (no significant deltas across ${deltas.length} dimensions)`);
  } else {
    for (const d of notable) {
      const sign = d.deltaBMinusA !== null && d.deltaBMinusA > 0 ? "+" : "";
      const deltaStr = d.deltaBMinusA !== null ? `${sign}${d.deltaBMinusA}` : "n/a";
      lines.push(
        `  - ${d.id}: A=${d.aScore ?? "n/a"}${d.aTriggered ? "*" : ""} -> B=${d.bScore ?? "n/a"}${d.bTriggered ? "*" : ""} (${deltaStr})${improvementExclusionTag(d)}`
      );
    }
    const quiet = deltas.length - notable.length;
    if (quiet > 0) {
      lines.push(`  (${quiet} unchanged dimensions omitted; pass { verbose: true } for all)`);
    }
  }

  return lines.join("\n");
}
