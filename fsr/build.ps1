#Requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Checkout,
    [string]$OutDir = (Join-Path $PSScriptRoot 'out'),
    [ValidateRange(1,16)][int]$Jobs = 2
)
$ErrorActionPreference = 'Stop'
if (-not $IsWindows -or -not [Environment]::Is64BitProcess) { throw 'Use 64-bit PowerShell on Windows.' }
function Confirm-BuildStep([string]$Name) {
    if ($LASTEXITCODE) { throw "$Name failed ($LASTEXITCODE)" }
}
$revision = 'c6efa6bf7f2027b3ec94f28578bb5965eabb9e55'
$source = (Resolve-Path -LiteralPath $Checkout).ProviderPath
$out = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutDir)
if ((Test-Path -LiteralPath $out) -and (Get-ChildItem -LiteralPath $out -Force | Select-Object -First 1)) {
    throw 'Choose a new or empty -OutDir.'
}
$env:GIT_NO_LAZY_FETCH = '1'
$env:GIT_ALLOW_PROTOCOL = 'file'
$env:GIT_LFS_SKIP_SMUDGE = '1'
$head = git -C $source rev-parse HEAD
if ($LASTEXITCODE -or $head -ne $revision) { throw "Check out FidelityFX SDK v1.1.4 at $revision." }

$vswhere = Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Microsoft Visual Studio\Installer\vswhere.exe'
$install = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -format json | ConvertFrom-Json
if (-not $install) { throw 'Visual Studio C++ tools not found.' }
$vs = $install.installationPath
$generator = switch (([version]$install.installationVersion).Major) {
    17 { 'Visual Studio 17 2022' }
    18 { 'Visual Studio 18 2026' }
    default { throw 'Use Visual Studio 2022 or 2026.' }
}
$env:VSCMD_SKIP_SENDTELEMETRY = '1'
$env:MSBUILDDISABLENODEREUSE = '1'
Import-Module "$vs\Common7\Tools\Microsoft.VisualStudio.DevShell.dll"
Enter-VsDevShell -VsInstallPath $vs -SkipAutomaticLocation -DevCmdArguments '-arch=amd64 -host_arch=amd64' | Out-Null

# Export committed inputs into the build tree so the SDK checkout stays unchanged.
$kit = (New-Item -ItemType Directory -Path "$out/src" -Force).FullName
$archive = Join-Path $out 'sdk.tar'
$files = @('sdk/CMakeLists.txt','sdk/toolchain.cmake','sdk/LICENSE.txt','sdk/src','sdk/include','sdk/libs',
           'sdk/tools/binary_store/FidelityFX_SC.exe','sdk/tools/binary_store/dxcompiler.dll','sdk/tools/binary_store/dxil.dll')
git -C $source -c core.autocrlf=false -c core.longpaths=true archive --format=tar "--output=$archive" $revision -- @files
Confirm-BuildStep 'SDK export'
cmake -E chdir $kit cmake -E tar xf $archive
Confirm-BuildStep 'SDK extraction'
$env:GIT_CEILING_DIRECTORIES = $out
$patch = Join-Path $out 'sdk-dx12.patch'
[IO.File]::WriteAllText($patch, [IO.File]::ReadAllText("$PSScriptRoot/sdk-dx12.patch").Replace("`r`n","`n"))
git -C $kit -c core.autocrlf=false apply --whitespace=error-all $patch
Confirm-BuildStep 'DX12 patch'
$sdk = Join-Path $kit 'sdk'
$dx12 = Get-FileHash -LiteralPath "$sdk/src/backends/dx12/ffx_dx12.cpp"
if ($dx12.Hash -ne 'b330f1c7d87a749c3dd57f29b3902a48f4447d7e5f6d8c1c7483296ece8fc777') {
    throw 'Unexpected patched DX12 backend.'
}
$compiler = Get-FileHash -LiteralPath "$sdk/tools/binary_store/FidelityFX_SC.exe"
if ($compiler.Hash -ne '75480f2245e7b2cac300b013fad1453d4b966e5bd52c69205a40537de05f02a9') {
    throw 'Unexpected FidelityFX shader compiler.'
}

$build = Join-Path $out 'build'
cmake -S $sdk -B $build -G $generator -A x64 '-DCMAKE_POLICY_VERSION_MINIMUM=3.10' -DFFX_API_BACKEND=DX12_X64 `
    -DFFX_ALL=OFF -DFFX_FSR3=OFF -DFFX_FSR3UPSCALER=ON -DFFX_OF=OFF -DFFX_FI=OFF `
    -DFFX_BUILD_AS_DLL=OFF -DFFX_AUTO_COMPILE_SHADERS=ON
Confirm-BuildStep 'FSR configuration'
cmake --build $build --config Release --target ffx_fsr3upscaler_x64 ffx_backend_dx12_x64 `
    --parallel $Jobs -- "/p:CL_MPCount=$Jobs" /nologo
Confirm-BuildStep 'FSR compilation'
$tables = @(Get-ChildItem -LiteralPath $build -Recurse -File -Filter 'ffx_fsr3upscaler_*_permutations.h')
if ($tables.Count -ne 40 -or $tables.Where({$_.Length -eq 0}).Count) { throw 'Incomplete FSR shader set.' }

$lib = Join-Path $sdk 'bin/ffx_sdk'
$exports = 'LabSrCreate','LabSrDestroy','LabSrRecord','LabSrGetArithmetic'
$flags = foreach ($name in $exports) { "/EXPORT:$name" }
cl.exe /nologo /std:c++17 /O2 /W4 /MD /EHsc /GR- /GS /Gy /DNDEBUG /DWIN32_LEAN_AND_MEAN /DNOMINMAX `
    "/I$sdk/include" /LD "/Fo$out/LabSr.obj" "/Fe$out/LabSr.dll" "$PSScriptRoot/LabSr.cpp" `
    /link /INCREMENTAL:NO /OPT:REF /OPT:ICF /DYNAMICBASE /NXCOMPAT "/IMPLIB:$out/LabSr.lib" @flags `
    "$lib/ffx_fsr3upscaler_x64.lib" "$lib/ffx_backend_dx12_x64.lib" dxgi.lib dxguid.lib d3d12.lib user32.lib `
    "$sdk/libs/pix/bin/x64/WinPixEventRuntime.lib"
Confirm-BuildStep 'LabSr link'
$symbols = (dumpbin.exe /nologo /exports "$out/LabSr.dll") -join [Environment]::NewLine
Confirm-BuildStep 'LabSr export check'
foreach ($name in $exports) {
    if ($symbols -notmatch "\b$name\b") { throw "Missing export $name" }
}
Get-FileHash -LiteralPath "$out/LabSr.dll","$out/LabSr.lib"
