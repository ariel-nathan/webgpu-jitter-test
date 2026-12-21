# Which way should motion vectors point?

A surface moves 3.25 input pixels to the right. Its motion vector points back to the previous frame, so it is **(−3.25, 0)**. Camera jitter is reported separately.

The [test](capture.mjs) moves a textured plane left, right, up and down. For each direction, only the motion texture changes between runs. We start each 18-frame sequence with a reset. The input is 1280 × 720 and the output is 1920 × 1080.

[See the side-by-side images, FLIP error maps and scores](../gallery/)

## Check the results

Run `node motion/verify.mjs` from the repository root with Node.js 22 or newer. The [scorer](verify.mjs) reads the saved pixels without a GPU or external packages.

| Linear red RMSE ↓ | Input pixels | Zero | Reversed | Output pixels | Jitter included | Reversed / input |
|---|---:|---:|---:|---:|---:|---:|
| [FSR 3.1.4 · RTX 4080](results/fsr-nvidia/report.json) | 0.016286 | 0.134619 | 0.111703 | 0.097980 | 0.046414 | 6.86× |
| [FSR 3.1.4 · Radeon Graphics](results/fsr-amd/report.json) | 0.016375 | 0.134571 | 0.111682 | 0.097989 | 0.046812 | 6.82× |
| [DLSS · RTX 4080](results/dlss-nvidia/report.json) | 0.018542 | 0.035780 | 0.135470 | 0.031543 | 0.043996 | 7.31× |

The table pools squared errors across four directions before taking the square root. The scorer also prints each direction. Reversing motion affected vertical movement much more than horizontal movement in this DLSS run. Compare columns within a row. One synthetic pattern cannot rank upscalers.

## How it works

The camera uses a centered Halton sequence in bases 2 and 3. Positive X points right and positive Y points down. Depth stays at 0.5. For surface velocity `v` and projected jitter `j`, the five motion inputs are `−v`, zero, `v`, `−1.5v` and `−v + j(previous) − j(current)`. The first frame uses zero motion.

Each capture saves the final frame’s central 256 × 192 red values as little-endian binary16, in the direction and mode order in `report.json`. The reference evaluates the continuous pattern at the unjittered output pixel center, converted to input pixels and shifted back by 17 steps. Every value in the crop contributes to the score.

## Capture again

Use the [patched Dawn build](../dawn/README.md) on Windows and a new output directory. To run FSR, use the [FSR build](../fsr/README.md) instead.

```powershell
node motion/capture.mjs ../jitter-dlss/build/dawn/dawn.node "RTX 4080" run-motion
node motion/verify.mjs run-motion
```
