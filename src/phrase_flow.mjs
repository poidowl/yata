import { percentile } from "./dsp.mjs";

// Two time scales: a brief dip between voiced shoulders and the slower
// loudness contour within uninterrupted active runs. Neither ranks a voice.
export function measurePhraseFlow(frames, activeIndices, hopSec) {
  const offset = Math.max(1, Math.round(0.03 / hopSec));
  const width = Math.max(1, Math.round(0.20 / hopSec));
  const dips = [], contours = [];
  let worst = 0, worstTime = null, run = 0, power = 0, previous = -2;
  for (const i of activeIndices) {
    if (i !== previous + 1) { run = 0; power = 0; }
    previous = i;
    run++;
    power += frames[i].rms ** 2;
    if (run > width) power -= frames[i - width].rms ** 2;
    if (run >= width && frames[i].voiced) {
      contours.push(10 * Math.log10(Math.max(1e-16, power / width)));
    }
    // Wait for both shoulders, so a pause cannot join separate active runs.
    if (run <= 2 * offset || !frames[i].voiced || !frames[i - 2 * offset].voiced) continue;
    const mid = frames[i - offset];
    const dip = Math.max(0, Math.min(frames[i].rmsDb, frames[i - 2 * offset].rmsDb) - mid.rmsDb);
    dips.push(dip);
    if (dip > worst) { worst = dip; worstTime = mid.timeSec; }
  }
  const round = x => Math.round(x * 100) / 100;
  return {
    dipP90Db: dips.length >= 8 ? round(percentile(dips, 0.9)) : null,
    dipWindows: dips.length,
    worstDipSec: worstTime === null ? null : Math.round(worstTime * 1000) / 1000,
    contourRangeDb: contours.length >= 8 ? round(percentile(contours, 0.9) - percentile(contours, 0.1)) : null,
    contourWindows: contours.length,
  };
}
