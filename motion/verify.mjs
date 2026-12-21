import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const root = dirname(fileURLToPath(import.meta.url));
const folders = process.argv.slice(2);
if (!folders.length) {
  for (const name of ['fsr-nvidia', 'fsr-amd', 'dlss-nvidia'])
    folders.push(join(root, 'results', name));
}

function half(bits) {
  const exponent = (bits >> 10) & 31;
  const fraction = bits & 1023;
  if (exponent === 31) throw Error('Nonfinite pixel');
  const value = exponent ? (1024 + fraction) * 2 ** (exponent - 25) : fraction * 2 ** -24;
  return bits & 0x8000 ? -value : value;
}

function reference(x, y, vx, vy) {
  const a = 2 * Math.PI * ((x + 0.5) / 1.5 - 17 * vx);
  const b = 2 * Math.PI * ((y + 0.5) / 1.5 - 17 * vy);
  return 0.5 + 0.13 * Math.sin(a/43 + b/17) + 0.10 * Math.cos(b/31 - a/59)
       + 0.09 * Math.cos(a/6 + b/13) + 0.08 * Math.sin(a/3 + b/47)
       + 0.05 * Math.sin(b/4 - a/67);
}

for (const folder of folders) {
  const {adapterName, speeds, modes, sha256} = JSON.parse(readFileSync(join(folder, 'report.json')));
  const red = gunzipSync(readFileSync(join(folder, 'red.f16.gz')));
  if (red.length !== speeds.length * modes.length * 256 * 192 * 2 ||
      createHash('sha256').update(red).digest('hex') !== sha256)
    throw Error('Unexpected pixel data in ' + folder);

  const sums = Object.fromEntries(modes.map(mode => [mode, 0]));
  const rows = {};
  let offset = 0;
  for (const [vx, vy] of speeds) {
    const row = {};
    for (const mode of modes) {
      let sum = 0;
      for (let y = 444; y < 636; ++y) {
        for (let x = 832; x < 1088; ++x) {
          const sample = half(red.readUInt16LE(offset));
          offset += 2;
          sum += (sample - reference(x, y, vx, vy)) ** 2;
        }
      }
      sums[mode] += sum;
      row[mode] = Math.sqrt(sum / (256 * 192)).toFixed(6);
    }
    rows[[vx, vy].join(', ')] = row;
  }
  const rms = mode => Math.sqrt(sums[mode] / (speeds.length * 256 * 192));
  rows.pooled = Object.fromEntries(modes.map(mode => [mode, rms(mode).toFixed(6)]));
  console.log(folder, adapterName);
  console.table(rows);
  console.log('Reversed / input', (rms('reversed') / rms('input')).toFixed(2));
}
