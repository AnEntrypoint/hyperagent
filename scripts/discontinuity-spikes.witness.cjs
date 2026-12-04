// Compares discontinuity-spikes.cjs with a brute-force local RMS on the same samples.
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sr = 48000, frames = sr * 2;
let seed = 12345;
const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296) - 0.5;
const raw = Buffer.alloc(frames * 4);
const x = new Float64Array(frames);
for (let i = 0; i < frames; i++) {
  const amp = i < sr ? 0.2 : 0.002;
  const v = amp * 2 * rnd() + 0.3 * Math.sin(2 * Math.PI * 440 * i / sr);
  const q = Math.max(-2147483648, Math.min(2147483647, Math.round(v * 2147483648)));
  raw.writeInt32LE(q, i * 4);
  x[i] = q / 2147483648;
}
for (const s of [0.5, 1.2, 1.7]) {
  const at = Math.round(s * sr);
  x[at] += 0.5;
  raw.writeInt32LE(Math.round(x[at] * 2147483648), at * 4);
}
const file = path.join(os.tmpdir(), 'discontinuity-spikes-witness.raw');
fs.writeFileSync(file, raw);
const out = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, 'discontinuity-spikes.cjs'), file, '1', '1', String(sr)], { encoding: 'utf8' }));
const detected = out.channels[0].spikes;
const win = Math.round(0.01 * sr), minGap = Math.round(0.001 * sr);
const d2 = new Float64Array(frames);
for (let i = 2; i < frames; i++) d2[i] = Math.abs(x[i] - 2 * x[i - 1] + x[i - 2]);
let last = -1e9, expected = 0;
for (let i = win; i < frames - win; i++) {
  let s = 0;
  for (let k = i - win; k < i; k++) s += d2[k] * d2[k];
  const local = Math.sqrt(s / win) + 1e-9;
  if (d2[i] > 8 * local && d2[i] > 0.02 && i - last > minGap) { expected++; last = i; }
}
// The impulse at 0.5 s sits in the loud noise section, where the 8x rule masks it, so two detections is the correct count.
const ok = detected === expected && expected >= 2;
console.log(JSON.stringify({ detected, expected, ok }));
process.exit(ok ? 0 : 1);
