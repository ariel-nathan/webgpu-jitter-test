import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

const [addon, adapterName, folder] = process.argv.slice(2);
if (!folder) throw Error('node motion/capture.mjs <dawn.node> <adapter> <new folder>');
const { create, globals } = createRequire(import.meta.url)(resolve(addon));
const { GPUTextureUsage: T, GPUBufferUsage: B, GPUMapMode: M } = globals;
const gpu = create(['backend=d3d12', 'adapter=' + adapterName, 'enable-dawn-features=allow_unsafe_apis']);
const adapter = await gpu.requestAdapter({powerPreference: 'high-performance'});
const feature = 'chromium-experimental-super-resolution';
if (!adapter?.features.has(feature) || adapter.info.isFallbackAdapter)
  throw Error('A hardware adapter with experimental super resolution is required');

const speeds = [[3.25, 0], [-3.25, 0], [0, 3.25], [0, -3.25]];
const modes = ['input', 'zero', 'reversed', 'output', 'jittered'];

function halton(i, base) {
  let value = 0;
  for (let w = 1 / base; i; w /= base, i = Math.floor(i / base)) value += w * (i % base);
  return value - 0.5;
}

function jitter(t) {
  return [halton(t + 1, 2), halton(t + 1, 3)];
}

function motion(v, mode, t, axis) {
  if (!t || mode === 'zero') return 0;
  if (mode === 'reversed') return v;
  if (mode === 'output') return -1.5 * v;
  if (mode === 'jittered') return -v + jitter(t - 1)[axis] - jitter(t)[axis];
  return -v;
}

const shader = /* wgsl */ `
struct Frame {
    shift: vec2f,
    jitter: vec2f,
    motion: vec2f,
}
@group(0) @binding(0) var<uniform> u: Frame;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
    let corners = array(vec2f(-1,-1), vec2f(3,-1), vec2f(-1,3));
    return vec4f(corners[i], 0, 1);
}

struct Input {
    @location(0) color: vec4f,
    @location(1) depth: f32,
    @location(2) motion: vec2f,
}
@fragment fn fs(@builtin(position) p: vec4f) -> Input {
    let a = 6.28318530718 * (p.xy - u.shift - u.jitter);
    let f = 0.50 + 0.13 * sin(a.x / 43.0 + a.y / 17.0)
                 + 0.10 * cos(a.y / 31.0 - a.x / 59.0)
                 + 0.09 * cos(a.x / 6.0 + a.y / 13.0)
                 + 0.08 * sin(a.x / 3.0 + a.y / 47.0)
                 + 0.05 * sin(a.y / 4.0 - a.x / 67.0);
    return Input(vec4f(f, f, f, 1), 0.5, u.motion);
}
`;

const device = await adapter.requestDevice({requiredFeatures: [feature]});
const queue = device.queue;
const width = 256, height = 192;
const pixels = Buffer.alloc(width * height * 2 * speeds.length * modes.length);
let offset = 0;
try {
  device.pushErrorScope('validation');
  const formats = ['rgba16float', 'r32float', 'rg16float'];
  const inputs = formats.map(format => device.createTexture({
    size: [1280, 720], format, usage: T.TEXTURE_BINDING | T.RENDER_ATTACHMENT
  }));
  const output = device.createTexture({
    size: [1920, 1080], format: formats[0], usage: T.TEXTURE_BINDING | T.STORAGE_BINDING | T.COPY_SRC
  });
  const colorAttachments = inputs.map(t => ({
    view: t.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0]
  }));
  const module = device.createShaderModule({code: shader});
  const pipeline = await device.createRenderPipelineAsync({
    layout: 'auto', vertex: {module, entryPoint: 'vs'},
    fragment: {module, entryPoint: 'fs', targets: formats.map(format => ({format}))}
  });
  const uniform = device.createBuffer({size: 24, usage: B.UNIFORM | B.COPY_DST});
  const group = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0), entries: [{binding: 0, resource: {buffer: uniform}}]
  });
  const stage = device.createBuffer({size: width * height * 8, usage: B.COPY_DST | B.MAP_READ});

  for (const speed of speeds) {
    for (const mode of modes) {
      for (let t = 0; t < 18; ++t) {
        const shift = speed.map(v => v * t);
        const vectors = speed.map((v, axis) => motion(v, mode, t, axis));
        queue.writeBuffer(uniform, 0, new Float32Array([...shift, ...jitter(t), ...vectors]));
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginRenderPass({colorAttachments});
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.draw(3);
        pass.end();
        queue.submit([encoder.finish()]);
        queue.experimentalReconstructFrame(...inputs, output, ...jitter(t), t === 0);
      }
      const encoder = device.createCommandEncoder();
      encoder.copyTextureToBuffer({texture: output, origin: [832, 444]},
        {buffer: stage, bytesPerRow: width * 8}, [width, height]);
      queue.submit([encoder.finish()]);
      await stage.mapAsync(M.READ);
      const data = new Uint16Array(stage.getMappedRange());
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] !== 0x3c00) throw Error('Expected opaque output');
        offset = pixels.writeUInt16LE(data[i], offset);
      }
      stage.unmap();
    }
  }
  const error = await device.popErrorScope();
  if (error) throw error;
} finally {
  device.destroy();
}

const { vendor, architecture, description } = adapter.info;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const report = {vendor, architecture, description, adapterName, addonSHA256: sha256(readFileSync(addon)),
                speeds, modes, sha256: sha256(pixels)};
mkdirSync(folder);
writeFileSync(join(folder, 'red.f16.gz'), gzipSync(pixels));
writeFileSync(join(folder, 'report.json'), JSON.stringify(report, null, 2) + '\n');
