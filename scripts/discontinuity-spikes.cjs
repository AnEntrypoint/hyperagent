const fs = require('fs');
const [file, chanList, chArg = '20', srArg = '48000'] = process.argv.slice(2);
if (!file || !chanList) {
  console.error('usage: node scripts/discontinuity-spikes.cjs <s32le-raw> <1-based channels, comma list> [channelCount=20] [sampleRate=48000]');
  process.exit(2);
}
const ch = Number(chArg), sr = Number(srArg), win = Math.round(0.01 * sr), minGap = Math.round(0.001 * sr);
const buf = fs.readFileSync(file);
const frames = Math.floor(buf.length / (ch * 4));
const report = [];
for (const c1 of chanList.split(',').map(Number)) {
  const c = c1 - 1;
  const v = new Float64Array(frames);
  let energy = 0;
  for (let i = 0; i < frames; i++) { const x = buf.readInt32LE((i * ch + c) * 4) / 2147483648; v[i] = x; energy += x * x; }
  const rmsDb = 10 * Math.log10(energy / frames + 1e-20);
  if (rmsDb < -60) { report.push({ channel: c1, rmsDb: +rmsDb.toFixed(1), active: false }); continue; }
  const d2 = new Float64Array(frames);
  for (let i = 2; i < frames; i++) d2[i] = Math.abs(v[i] - 2 * v[i - 1] + v[i - 2]);
  let sumsq = 0;
  for (let i = 0; i < win && i < frames; i++) sumsq += d2[i] * d2[i];
  const spikes = [];
  let last = -1e9;
  for (let i = win; i < frames - win; i++) {
    const local = Math.sqrt(sumsq / win) + 1e-9;
    if (d2[i] > 8 * local && d2[i] > 0.02 && i - last > minGap) { spikes.push(i); last = i; }
    sumsq += d2[i + win] * d2[i + win] - d2[i - win] * d2[i - win];
  }
  const seconds = Math.ceil(frames / sr);
  const perSecond = new Array(seconds).fill(0);
  for (const s of spikes) perSecond[Math.floor(s / sr)]++;
  report.push({ channel: c1, rmsDb: +rmsDb.toFixed(1), active: true, spikes: spikes.length, maxPerSecond: Math.max(...perSecond), secondsWithSpikes: perSecond.filter((n) => n > 0).length + '/' + seconds, firstSpikesS: spikes.slice(0, 8).map((s) => +(s / sr).toFixed(3)) });
}
console.log(JSON.stringify({ file, frames, seconds: +(frames / sr).toFixed(2), rule: 'second difference above 8x the local 10 ms RMS and above 0.02, at least 1 ms apart', channels: report }, null, 1));
