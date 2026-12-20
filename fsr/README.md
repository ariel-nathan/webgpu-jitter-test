# FSR 3.1.4 for Windows x64

`LabSr.dll` reconstructs 1280 × 720 frames at 1920 × 1080 on a D3D12 direct queue.
[LabSr.h](LabSr.h) defines the texture formats, motion vectors and reset behavior.

Install 64-bit PowerShell 7, Git, Visual Studio 2022 or 2026 with the desktop C++
tools and Windows SDK, and CMake (3.23+ for VS 2022, 4.2+ for VS 2026).
From the repository root, run

```powershell
git clone --depth 1 --no-checkout --branch v1.1.4 https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK.git ../fx114
pwsh -NoProfile -File ./fsr/build.ps1 -Checkout ../fx114
```

The script checks [AMD's SDK revision](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/tree/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55)
and builds from a clean export. The shader compiler, DXC and PIX import library come
from that revision. Our [DX12 patch](sdk-dx12.patch) keeps descriptors valid for
queued clears and cleans up failed allocations. See [AMD's license](LICENSE-FidelityFX.txt).

Link `fsr/out/LabSr.lib` and put `fsr/out/LabSr.dll` beside the Dawn Node module.
Use `-OutDir` to choose another empty folder. Short paths work best for generated shaders.

The SDK can emit the same shaders in a different order. Compare test results
across builds because the DLL hash can change.
