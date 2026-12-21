# What does a reversed vector look like?

The same DLSS run shows two very different effects. Reversing motion on a plane moving down drops PSNR by **23.1 dB**. Moving right, the drop is **1.3 dB**. The pooled RMSE hides that difference.

[All 18 comparisons](#all-comparisons) · [Scores for all 78 cases](metrics.csv) · [Reproduce](#reproduce)

![Downward motion in DLSS. Reversing the vectors washes out the pattern and raises mean FLIP from 0.028 to 0.339.](dlss-nvidia-down.png)

![Rightward motion in DLSS. The pattern survives and mean FLIP rises from 0.036 to 0.043.](dlss-nvidia-right.png)

## All comparisons

The top row shows the reference and two reconstructions. The bottom row shows [NVlabs FLIP](https://github.com/NVlabs/flip) error against the same reference on a fixed color scale. Brighter means more visible error. Open a PNG at 100% zoom to inspect the original pixels.

| Capture | Motion → | Motion ← | Motion ↓ | Motion ↑ | Jitter X | Jitter Y |
|---|---|---|---|---|---|---|
| DLSS · RTX 4080 | [Right](dlss-nvidia-right.png) | [Left](dlss-nvidia-left.png) | [Down](dlss-nvidia-down.png) | [Up](dlss-nvidia-up.png) | [X](dlss-nvidia-jitter-x.png) | [Y](dlss-nvidia-jitter-y.png) |
| FSR 3.1.4 · RTX 4080 | [Right](fsr-nvidia-right.png) | [Left](fsr-nvidia-left.png) | [Down](fsr-nvidia-down.png) | [Up](fsr-nvidia-up.png) | [X](fsr-nvidia-jitter-x.png) | [Y](fsr-nvidia-jitter-y.png) |
| FSR 3.1.4 · Radeon Graphics | [Right](fsr-amd-right.png) | [Left](fsr-amd-left.png) | [Down](fsr-amd-down.png) | [Up](fsr-amd-up.png) | [X](fsr-amd-jitter-x.png) | [Y](fsr-amd-jitter-y.png) |

![Downward motion in FSR on Radeon. Reversed motion blurs detail and leaves diagonal bands in the error map.](fsr-amd-down.png)

## Reproduce

From the repository root with Python 3.12 in a fresh virtual environment, run the following commands. The saved readbacks are included. No GPU, SDK or browser build is needed.

```sh
python -m pip install -r gallery/requirements.txt
python gallery/render.py
```

The [script](render.py) checks each capture's SHA-256 and regenerates the figures and CSV. To compare RMSE with the original scorers, run `node motion/verify.mjs` and `node verify.mjs` with Node 22 or newer.

## Reading the scores

- **[Motion](../motion/)** uses all 256 × 192 saved linear red samples from the last frame. The reference evaluates the moving pattern at unjittered output pixel centers. Each figure compares current-to-previous motion in input pixels with its negative.
- **[Jitter](../README.md#what-changed)** measures reconstructed stripe detail. We add 0.5 to both the signed half-difference and its reference to display them as gray. This leaves RMSE unchanged. SSIM and FLIP describe that centered signal. Scores cover all 1872 × 312 samples. Figures show the center 256 × 192 at native scale.
- **RMSE, PSNR and [SSIM](https://scikit-image.org/docs/stable/api/skimage.metrics.html#skimage.metrics.structural_similarity)** use linear values with a range of 1. PSNR is −20 log₁₀(RMSE) in dB. SSIM uses an 11 × 11 Gaussian window, σ = 1.5 and population covariance. Negative SSIM is possible when the pattern flips phase.
- **LDR-FLIP** uses the saved channel replicated into linear RGB, 67 pixels per degree and the evaluator’s magma palette. We encode only the displayed grayscale crops as sRGB. Metrics precede PNG quantization.

Higher PSNR and SSIM and lower RMSE and FLIP indicate a closer match. These synthetic patterns isolate input conventions. They do not measure full-color or temporal quality in games.
