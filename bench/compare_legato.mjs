// Compare two recordings of the same phrase using Carbon's diagnostic axes.
import { readFileSync } from "node:fs";
import { decodeWavBuffer } from "../src/wav.mjs";
import { extractFeatures } from "../src/features.mjs";
import { LEGATO_FALSIFIERS } from "../src/falsifiers/legato.mjs";

const paths = process.argv.slice(2);
if (paths.length !== 2) {
  console.error("Usage: node bench/compare_legato.mjs before.wav after.wav");
  process.exit(2);
}
const features = paths.map(path => {
  const { samples, sampleRate } = decodeWavBuffer(readFileSync(path));
  return extractFeatures(samples, sampleRate);
});
for (const axis of LEGATO_FALSIFIERS) {
  console.log(axis.id);
  features.forEach((f, i) => {
    const { triggered, where, evidence } = axis.detect(f);
    const time = where?.startSec === undefined ? "" : ` @${where.startSec}s`;
    console.log(`  ${i === 0 ? "A" : "B"} ${triggered ? "flag" : "no flag"}${time}  ${evidence}`);
  });
}
console.log("Phrase flow: brief level dips / slow level contour");
features.forEach(({ phraseFlow: f }, i) => {
  const db = value => value === null ? "n/a" : value + " dB";
  console.log(`  ${i === 0 ? "A" : "B"} dip P90=${db(f.dipP90Db)} (n=${f.dipWindows}, deepest @${f.worstDipSec ?? "n/a"}s); contour P90-P10=${db(f.contourRangeDb)} (n=${f.contourWindows})`);
});
