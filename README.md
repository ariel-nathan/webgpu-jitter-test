# Does the sign of jitter matter?

Reversing the reported jitter on either axis more than doubled stripe error in these tests. The original [GPUWeb #11088 experiment](https://github.com/gpuweb/gpuweb/issues/11088#issuecomment-7877532375) tested X. We repeated it on Y.

[See the side-by-side images, FLIP error maps and scores](gallery/)

## Check the numbers

With Node.js 22 or newer, run this from the repo root. No packages or GPU are needed.

```sh
node verify.mjs
```

The script checks the input signals and recomputes signed stripe RMSE from [saved pixels](results) using an independent sine reference. Lower is better.

| 1280 × 720 → 1920 × 1080 | Declared X | Zero X | Reversed X |
| --- | ---: | ---: | ---: |
| [FSR 3.1.4 · RTX 4080](results/fsr-nvidia/report.json) | 0.097251 | 0.186495 | 0.266326 |
| [FSR 3.1.4 · Radeon Graphics](results/fsr-amd/report.json) | 0.096978 | 0.185283 | 0.265094 |
| [DLSS · RTX 4080](results/dlss-nvidia/report.json) | 0.078392 | 0.182926 | 0.278286 |

| 1280 × 720 → 1920 × 1080 | Declared Y | Zero Y | Reversed Y |
| --- | ---: | ---: | ---: |
| [FSR 3.1.4 · RTX 4080](results/fsr-nvidia-y/report.json) | 0.097237 | 0.186401 | 0.266287 |
| [FSR 3.1.4 · Radeon Graphics](results/fsr-amd-y/report.json) | 0.096920 | 0.186175 | 0.266235 |
| [DLSS · RTX 4080](results/dlss-nvidia-y/report.json) | 0.088924 | 0.179690 | 0.267340 |

Compare columns within a row. The prototype passed a fixed frame interval of 33.333 ms to FSR and 16.667 ms to DLSS.

## What changed?

[The test](phase.mjs) renders two 18-frame sequences with opposite stripes over the same textured background. The X test uses vertical stripes. For Y we rotate the stripe and background patterns and swap the two offsets. The output size and score region stay fixed. The stripes disappear from the last input, so both final inputs are identical. The upscaler can only recover the difference from earlier frames.

We define jitter as the shift of projected geometry in **input pixels**, positive right and down. For the tested axis we pass the measured offset, zero or its negative to the upscaler. The other offset, input images, depth (0.5) and motion (zero) stay fixed across those three cases.

The measured detail is half the difference between the two final outputs. This cancels their shared background.

```text
D = (redA − redB) / 2
Q = 0.25 × sin(π × ((p + 0.5) / 1.5 − 0.5))
signed RMSE = sqrt(mean((D − Q)²))
```

Here p is the zero-based output column for X and row for Y. We score linear red in the textured band, excluding 24 output pixels on each edge. That leaves 1,872 × 312 samples. An upscaler returning the same output for both sequences scores 0.176777. This small synthetic pattern tests a convention. It cannot rank overall image quality or establish a conformance threshold.

## Run on a GPU

The original X runs used a patched Chromium test shell on Windows with D3D12. The new Y captures and a repeat of X used the patched Dawn Node binding. All three repeated X captures matched the stored pixels byte for byte. To repeat the GPU work without building Chromium, use [the Dawn build instructions](dawn/README.md). Build one provider at a time. The test uses a private queue operation unavailable in stock browsers.

```powershell
node capture.mjs ../jitter-dlss/build/dawn/dawn.node "RTX 4080" run-rtx
node capture.mjs ../jitter-dlss/build/dawn/dawn.node "RTX 4080" run-rtx-y Y
node verify.mjs run-rtx run-rtx-y
```

Choose a unique adapter substring and a fresh output directory. For FSR, build the [FidelityFX wrapper](fsr/README.md) and use the addon in `../jitter-fsr`. DLSS needs a compatible driver that advertises the [DirectSR command](https://microsoft.github.io/DirectX-Specs/DirectSR/DirectSR.html#directsr-meta-commands). The driver did not expose a DLSS model version. Hardware and driver differences can change the scores.

If you already have a compatible WebGPU implementation, call the same fixture directly.

```js
import { checkPhase } from './phase.mjs';
const report = await checkPhase(navigator.gpu, globalThis, {
  axis: 'Y', halton: true, zeroY: true, replay: true
});
console.log(report.normal.textured25.signedRMSE);
```

## Data and controls

- The centered Halton sequence uses bases 2 and 3, with inputs 2 through 18 followed by 1. The last projected offset is (0, −1/6) for X and (−1/6, 0) for Y. Each sequence starts with fresh history.
- The three original X reports contain both the original 18-frame run and a run with the gray and textured bands swapped. The Node command uses the original band positions for both axes. Read `report.{normal,zeroX,reversedX}.textured25.signedRMSE` or the corresponding Y keys. The gray controls respond differently, so the choice of background matters.
- A replay and a fresh-history reset matched their respective controls exactly in the measured red channel. The implementation allocates fresh history on reset. This does not measure an in-place vendor reset.
- The original Chromium reports retained aggregate measurements. We repeated the same runs with a readback callback to save pixels. Every reported metric matched. Each `red.f16.gz` contains six row-major little-endian binary16 red planes, A then B for declared, reversed and zero offsets in that order. Each plane covers x = 24…1895 and y = 744…1055. The SHA-256 covers the uncompressed bytes.
- The original reports identify the [Chromium](https://chromium.googlesource.com/chromium/src/+/8d9eca9a3a54136bca5acaaf086152fb2e8c184a) and [Dawn](https://dawn.googlesource.com/dawn/+/36527e562caf4214f89dece3cf62370cf47980ca) revisions. Each Y report includes the driver version and the SHA-256 of the Dawn addon. Only source changes and test data are included. Build SDK and driver components separately under their respective terms.
