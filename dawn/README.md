# Build a private Dawn addon

This is the Windows x64 Node host for the jitter test. Both builds expose the same opt-in queue operation. Each build uses one reconstruction provider. Use these addons only with trusted, local test inputs.

## Build

Use PowerShell 7, Git, Python 3.12 with venv, recent CMake and Ninja, and Visual Studio with the x64 C++ tools and a Windows SDK that includes DXC. The local build used Visual Studio 2026 and Windows SDK 10.0.26100.0.

Run from the repository root. Use a short, separate work directory outside the repository for each provider. The first run fetches the pinned Dawn revision, Dawn dependencies, Node headers, WebGPU IDL and Go. It installs Python generator dependencies inside the work directory.

```powershell
pwsh -NoProfile -File ./dawn/build.ps1 -Provider dlss -WorkDir ../jitter-dlss
```

For FSR, first [build the source plugin](../fsr/README.md). The default paths are `fsr/LabSr.h` and `fsr/out/LabSr.{dll,lib}`. Pass `-FsrDir` to select a different directory for the DLL and import library.

```powershell
pwsh -NoProfile -File ./dawn/build.ps1 -Provider fsr -WorkDir ../jitter-fsr
```

The addon is `<WorkDir>/build/dawn/dawn.node`. Keep the adjacent runtime DLLs in place. Use `-Jobs 2` to reduce compiler memory use. For a fully populated workspace, `-Offline` reuses the existing checkout, tool files, Python environment and Go module cache.

## What the patches do

Start from [Dawn 36527e562caf4214f89dece3cf62370cf47980ca](https://dawn.googlesource.com/dawn/+/36527e562caf4214f89dece3cf62370cf47980ca). The build checks the Git tree after each step.

| Step | Resulting Git tree |
| --- | --- |
| Clean checkout | `4aa864939bed9ab0d2a13ca9ea2125d965d5ea7e` |
| [Queue API and validation](queue.patch) | `2773c74893ecd9813dfe6a3264484df9a5f11a06` |
| Queue + [DLSS](dlss.patch) | `6206262199ad2549fe033b4dadc6b27e103dc1e2` |
| Queue + [FSR](fsr.patch) | `1f812ca9e562829d0f6608515c5577b629a2b2c8` |

DLSS uses the published [DirectSR meta-command interface](https://microsoft.github.io/DirectX-Specs/DirectSR/DirectSR.html#directsr-meta-commands). It checks for an NVIDIA driver advertising the native DLSS variant, matching settings and parameter layout. FSR uses a separately built FSR 3.1.4 plugin on NVIDIA or AMD adapters with DXC, wave operations and shader model 6.2 or higher.

These patches isolate the reconstruction paths used in the original Chromium experiment. The Node build omits browser integration, frame interpolation and ray queries. A Node rerun is an independent reproduction. Compare numerical results with their adapter, driver and host recorded.

## Queue contract

Create the addon instance with `backend=d3d12` and `enable-dawn-features=allow_unsafe_apis`. Check that the adapter exposes `chromium-experimental-super-resolution` and request that feature explicitly on the device. It remains private to these builds.

```js
device.queue.experimentalReconstructFrame(color, depth, motion, destination, jitterX, jitterY, reset);
```

| Argument | Size | Format | Required usage |
| --- | --- | --- | --- |
| Color | 1280 × 720 | `rgba16float` | `TEXTURE_BINDING` |
| Depth | 1280 × 720 | `r32float` | `TEXTURE_BINDING` |
| Motion | 1280 × 720 | `rg16float` | `TEXTURE_BINDING` |
| Destination | 1920 × 1080 | `rgba16float` | `STORAGE_BINDING` |

Use four distinct, live, internally allocated 2D textures on the same device, each with one sample, one layer and one mip. Include `COPY_SRC` for readback. Pass finite jitter strictly inside (−0.5, 0.5) per axis in source pixels. Jitter moves projected geometry. The sample position subtracts that offset. Motion is previous minus current position in unjittered source pixels.

The first frame and any texture replacement require `reset=true`. Each reset starts a fresh history. The queue retains native resources until their submission completes. The original [Dawn notices](LICENSE-Dawn.txt) apply.
