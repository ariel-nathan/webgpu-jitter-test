import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { checkPhase } from './phase.mjs';

const [addon, name, folder, axis='X'] = process.argv.slice(2);
if (!addon || !name || !folder || !['X','Y'].includes(axis)) {
  throw Error('Usage: node capture.mjs <path/to/dawn.node> <adapter substring> <new directory> [X|Y]');
}
const addonSHA256 = createHash('sha256').update(readFileSync(addon)).digest('hex');
const {create, globals} = createRequire(import.meta.url)(resolve(addon));
const gpu = create(['backend=d3d12', 'adapter=' + name, 'enable-dawn-features=allow_unsafe_apis']);
let label, driver;
const source = {
  async requestAdapter(options) {
    const adapter = await gpu.requestAdapter(options);
    if (!adapter || adapter.info.isFallbackAdapter) throw Error('A hardware D3D12 adapter is required');
    label = [adapter.info.vendor, adapter.info.architecture].filter(Boolean).join(' ') || name;
    driver = adapter.info.description;
    console.log('Adapter', label, driver);
    return adapter;
  }
};

const pixels = Buffer.alloc(6 * 1872 * 312 * 2);
let index = 0;
let offset = 0;
function onReadback(rgba) {
  // Skip the fresh, replay and reset controls. Keep the interior of the textured band.
  const frame = index++;
  if (frame < 1 || frame > 6) return;
  for (let y = 744; y < 1056; ++y) {
    for (let x = 24; x < 1896; ++x) {
      offset = pixels.writeUInt16LE(rgba[4 * (y * 1920 + x)], offset);
    }
  }
}

const report = await checkPhase(source, globals, {axis, halton: true, ['zero'+axis]: true, replay: true, onReadback});
if (index !== 9 || offset !== pixels.length) throw Error('Unexpected readback count');
const sha256 = createHash('sha256').update(pixels).digest('hex');
mkdirSync(folder);
writeFileSync(join(folder, 'red.f16.gz'), gzipSync(pixels));
const record = {label, driver, requestedAdapter: name, addonSHA256, sha256, report};
writeFileSync(join(folder, 'report.json'), JSON.stringify(record, null, 2) + '\n');
for (const key of ['normal', 'zero'+axis, 'reversed'+axis]) console.log(key, report[key].textured25.signedRMSE);
if (report.errors.length) console.warn('Fixture observations:', report.errors);
