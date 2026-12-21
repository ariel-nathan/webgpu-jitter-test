import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { phaseSelfTest } from './phase.mjs';

const width = 1920 - 48;
const height = 360 - 48;
const pixels = width * height;

function half(bits) {
  const e = (bits >> 10) & 31;
  const m = bits & 1023;
  if (e === 31) throw Error('Non-finite sample');
  const value = e === 0 ? m * 2 ** -24 : (1024 + m) * 2 ** (e - 25);
  return bits & 0x8000 ? -value : value;
}

// Derive the reference from source pixel centers independently of the shader.
const target = Array.from({length: 1920}, (_, x) =>
  0.25 * Math.sin(Math.PI * ((x + 0.5) / 1.5 - 0.5)));

function signedRMSE(red, start, axis) {
  let sum = 0;
  for (let i = 0; i < pixels; ++i) {
    const a = half(red.getUint16(2 * (start + i), true));
    const b = half(red.getUint16(2 * (start + pixels + i), true));
    const coordinate = axis === 'X' ? 24 + i % width : 744 + Math.floor(i / width);
    const error = (a - b) / 2 - target[coordinate];
    sum += error * error;
  }
  return Math.sqrt(sum / pixels);
}

function verify(folder, id) {
  const {label, sha256, report} = JSON.parse(readFileSync(join(folder, 'report.json')));
  const axis = report.axis ?? 'X';
  assert(axis === 'X' || axis === 'Y');
  if (id) assert.equal(axis, id.endsWith('-y') ? 'Y' : 'X');
  assert.equal(report.projectedOffsets.at(-1)[axis === 'X' ? 0 : 1], 0);
  const cases = ['normal', 'reversed' + axis, 'zero' + axis];
  const size = 2 * pixels * 2 * cases.length;
  const bytes = gunzipSync(readFileSync(join(folder, 'red.f16.gz')), {maxOutputLength: size});
  assert.equal(bytes.length, size);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256);
  const red = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const scores = {};
  for (const [i, key] of cases.entries()) {
    const actual = signedRMSE(red, 2 * pixels * i, axis);
    const recorded = report[key].textured25.signedRMSE;
    assert(Math.abs(actual - recorded) < 1e-12, key + ' in ' + folder + ' differs from the report');
    scores[key] = actual.toFixed(6);
  }
  console.log((id || label).padEnd(24), axis, scores.normal, scores['zero'+axis], scores['reversed'+axis]);
}

const {sourcePairsChecked} = phaseSelfTest();
console.log('CPU checks passed for', sourcePairsChecked, 'input pairs');
console.log('Signed RMSE'.padEnd(24), '  declared   zero     reversed');
const folders = process.argv.slice(2);
if (folders.length) {
  folders.forEach(folder => verify(folder));
} else {
  const root = dirname(fileURLToPath(import.meta.url));
  for (const suffix of ['', '-y']) {
    for (const name of ['fsr-nvidia', 'fsr-amd', 'dlss-nvidia']) {
      const id = name + suffix;
      verify(join(root, 'results', id), id);
    }
  }
}
