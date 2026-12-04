import test from "node:test";
import assert from "node:assert/strict";
import { measurePhraseFlow } from "../src/phrase_flow.mjs";

function profile(levels, indices = levels.map((_, i) => i)) {
  const frames = levels.map((db, i) => ({ rms: 10 ** (db / 20), rmsDb: db, voiced: true, timeSec: i / 100 }));
  return measurePhraseFlow(frames, indices, 0.01);
}
test("flow separates short dips from slow dynamics and ignores constant gain", () => {
  const contour = Array.from({ length: 200 }, (_, i) => -30 + 8 * Math.sin(i * Math.PI / 100));
  const dipped = contour.map((db, i) => db - (i % 10 < 2 ? 12 : 0));
  assert.ok(profile(contour).contourRangeDb > 8);
  assert.ok(profile(dipped).dipP90Db > profile(contour).dipP90Db + 8);
  assert.equal(profile(contour.map(() => -20)).contourRangeDb, 0);
  assert.deepEqual(profile(dipped), profile(dipped.map(db => db - 12)));
});
test("activity gaps cannot supply shoulders or contour windows", () => {
  const levels = Array(80).fill(-25);
  const flow = profile(levels, levels.map((_, i) => i).filter(i => i % 6 !== 0));
  assert.equal(flow.dipP90Db, null);
  assert.equal(flow.contourRangeDb, null);
  assert.equal(flow.worstDipSec, null);
});
