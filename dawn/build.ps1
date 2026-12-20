#Requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$WorkDir,
    [Parameter(Mandatory)][ValidateSet('dlss','fsr')][string]$Provider,
    [string]$FsrDir=(Join-Path $PSScriptRoot '../fsr/out'),
    [ValidateRange(1,32)][int]$Jobs=4,
    [switch]$Offline,
    [string]$ToolsDir,
    [string]$Python
)
$ErrorActionPreference='Stop'
if(-not $IsWindows -or -not [Environment]::Is64BitProcess){throw 'Use Windows x64 PowerShell'}
$Provider=$Provider.ToLowerInvariant()
$root=$ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($WorkDir)
$src=Join-Path $root 's'
$build=Join-Path $root 'build'
$tools=if($ToolsDir){(Resolve-Path -LiteralPath $ToolsDir).ProviderPath}else{"$root/tools"}
$py=if($Python){(Resolve-Path -LiteralPath $Python).ProviderPath}else{"$root/env/Scripts/python.exe"}
$revision='36527e562caf4214f89dece3cf62370cf47980ca'
$trees=@{
    base='4aa864939bed9ab0d2a13ca9ea2125d965d5ea7e'
    queue='2773c74893ecd9813dfe6a3264484df9a5f11a06'
    dlss='6206262199ad2549fe033b4dadc6b27e103dc1e2'
    fsr='1f812ca9e562829d0f6608515c5577b629a2b2c8'
}

function Confirm-Exit([string]$Action){
    if($LASTEXITCODE){throw "$Action failed ($LASTEXITCODE)"}
}
function Test-JitterDigest([string]$Path,[string]$Digest){
    if((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ne $Digest){
        throw "Unexpected SHA-256 for $Path"
    }
}
function Get-JitterTool([string]$Name,[string]$Url,[string]$Digest,[string]$Folder){
    $file=Join-Path $tools $Name
    if(-not (Test-Path -LiteralPath $file)){
        & curl.exe -fsSL --retry 2 --proto '=https' --proto-redir '=https' -o $file $Url
        Confirm-Exit "Fetch $Name"
    }
    Test-JitterDigest $file $Digest
    if($Folder -and -not (Test-Path -LiteralPath "$tools/$Folder")){
        New-Item -ItemType Directory -Path "$tools/$Folder" | Out-Null
        & tar.exe -xf $file -C "$tools/$Folder" --strip-components 1
        Confirm-Exit "Extract $Name"
    }
}
function Get-DawnTree {
    $tree=& git -C $src write-tree
    Confirm-Exit 'Read Dawn index'
    return $tree
}

$env:GIT_NO_LAZY_FETCH='1'
$env:GIT_LFS_SKIP_SMUDGE='1'
$env:GIT_TERMINAL_PROMPT='0'
$env:PYTHONDONTWRITEBYTECODE='1'
$env:PIP_DISABLE_PIP_VERSION_CHECK='1'
if($Offline){$env:GIT_ALLOW_PROTOCOL='file'}
if(-not (Test-Path -LiteralPath "$src/.git")){
    if($Offline){throw 'Missing offline Dawn checkout in WorkDir/s'}
    if((Test-Path -LiteralPath $root) -and (Get-ChildItem -LiteralPath $root -Force | Select-Object -First 1)){
        throw 'Use a new empty WorkDir for each provider.'
    }
    New-Item -ItemType Directory -Path $src -Force | Out-Null
    & git -C $src init --quiet
    Confirm-Exit 'Initialize Dawn checkout'
    & git -C $src config core.autocrlf false
    Confirm-Exit 'Set checkout line endings'
    & git -C $src config core.longpaths true
    Confirm-Exit 'Enable long paths in this checkout'
    & git -C $src fetch --quiet --depth=1 --no-tags https://dawn.googlesource.com/dawn $revision
    Confirm-Exit 'Fetch Dawn'
    & git -C $src checkout --quiet --detach FETCH_HEAD
    Confirm-Exit 'Check out Dawn'
}
$head=& git -C $src rev-parse HEAD
if($LASTEXITCODE -or $head -ne $revision){throw "Expected Dawn $revision"}
& git -C $src diff --quiet --ignore-submodules=all --
if($LASTEXITCODE){throw 'Unexpected unstaged changes in the Dawn checkout'}
$tree=Get-DawnTree
foreach($step in 'queue',$Provider){
    if($tree -eq $trees[$Provider]){break}
    if($tree -eq $trees[$step]){continue}
    $previous=if($step -eq 'queue'){'base'}else{'queue'}
    if($tree -ne $trees[$previous]){throw 'Wrong source tree. Use a separate WorkDir for each provider.'}
    & git -C $src apply --index --whitespace=error-all "$PSScriptRoot/$step.patch"
    Confirm-Exit "Apply $step.patch"
    $tree=Get-DawnTree
    if($tree -ne $trees[$step]){throw "Unexpected Dawn tree after $step.patch"}
}
Write-Output "Verified $Provider Dawn tree $tree"
if(-not $Offline){
    if(-not $Python){
        if(-not (Test-Path -LiteralPath $py)){
            & python -m venv "$root/env"
            Confirm-Exit 'Create local Python environment'
        }
        & $py -m pip install --quiet --no-cache-dir Jinja2==3.1.6 MarkupSafe==3.0.4
        Confirm-Exit 'Install local generator dependencies'
    }
    Push-Location -LiteralPath $src
    try{
        & $py -B tools/fetch_dawn_dependencies.py
        Confirm-Exit 'Fetch Dawn dependencies'
    }finally{Pop-Location}
    if(-not $ToolsDir){
        New-Item -ItemType Directory -Path $tools -Force | Out-Null
        Get-JitterTool 'node-addon-api.tgz' 'https://codeload.github.com/nodejs/node-addon-api/tar.gz/1e26dcb52829a74260ec262edb41fc22998669b6' '2143a6730301e6d84e0c3c0c6057d15d7af18188058bd9d0ec1820a2a358f233' 'node-addon-api'
        Get-JitterTool 'node-api-headers.tgz' 'https://codeload.github.com/nodejs/node-api-headers/tar.gz/d5cfe19da8b974ca35764dd1c73b91d57cd3c4ce' 'ec068a441c7d5563cc0eb94f15b42eb056abc070c4408f0cbde3792daea0d6a1' 'node-api-headers'
        Get-JitterTool 'go.zip' 'https://go.dev/dl/go1.26.12.windows-amd64.zip' '9c7ccefaccc9865cc5493fb02f6eddc053d45acbc6e86f30ab6c400613d7fcf4' 'go'
        Get-JitterTool 'webgpu-main.idl' 'https://raw.githubusercontent.com/gpuweb/gpuweb/22507c95ccb9e705eddc7cab8f28aa46b134f5fe/webgpu.idl' '5293ea7f38416cb37b0ddfc636286514ff622901caa19504a4bdede2ec5a80b2'
    }
}
Test-JitterDigest "$tools/webgpu-main.idl" '5293ea7f38416cb37b0ddfc636286514ff622901caa19504a4bdede2ec5a80b2'
Test-JitterDigest "$tools/go/bin/go.exe" 'a8fad7a4f4d426b19d6b2e6def4f2b244f1829aabfc68c80ea315e59f6210665'
Test-JitterDigest "$tools/node-addon-api/napi.h" '4cf3959ffb5df276606bb137bc14a79804e88da6e6cc31803c8f79bbc4a38180'
Test-JitterDigest "$tools/node-api-headers/include/node_api.h" '91a366969c310fd178b835d0d8459c009c83434d4fed3ed0b43492fa7e6e3879'
$env:TEMP=$env:TMP=(New-Item -ItemType Directory -Path "$root/temp" -Force).FullName
$env:VSCMD_SKIP_SENDTELEMETRY='1'
$env:MSBUILDDISABLENODEREUSE='1'
$vswhere=Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Microsoft Visual Studio\Installer\vswhere.exe'
$vs=& $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if(-not $vs){throw 'Visual Studio x64 C++ tools are required'}
Import-Module "$vs\Common7\Tools\Microsoft.VisualStudio.DevShell.dll"
Enter-VsDevShell -VsInstallPath $vs -SkipAutomaticLocation -DevCmdArguments '-arch=amd64 -host_arch=amd64' | Out-Null
$env:PATH="$(Split-Path -Parent $py);$env:PATH"
$env:GOCACHE="$root/gocache"
$env:GOMODCACHE="$root/gomod"
$env:GOPATH="$root/gopath"
$env:GOENV='off'
$env:GOTELEMETRY='off'
$env:GOFLAGS='-mod=readonly -p=2'
$env:GOTOOLCHAIN='local'
$env:PYTHONDONTWRITEBYTECODE='1'
if($Offline){$env:GOPROXY='off';$env:GIT_ALLOW_PROTOCOL='file'}
$opts=@(
    '-G','Ninja','-DCMAKE_C_COMPILER=cl','-DCMAKE_CXX_COMPILER=cl',
    '-DCMAKE_BUILD_TYPE=Release','-DCMAKE_POLICY_VERSION_MINIMUM=3.10',
    '-DDAWN_BUILD_TESTS=OFF','-DDAWN_BUILD_SAMPLES=OFF','-DDAWN_USE_GLFW=OFF',
    '-DDAWN_ENABLE_D3D11=OFF','-DDAWN_ENABLE_D3D12=ON','-DDAWN_ENABLE_VULKAN=OFF',
    '-DDAWN_ENABLE_NULL=OFF','-DDAWN_ENABLE_DESKTOP_GL=OFF','-DDAWN_ENABLE_OPENGLES=OFF',
    '-DDAWN_USE_BUILT_DXC=OFF','-DDAWN_BUILD_PROTOBUF=OFF','-DTINT_BUILD_IR_BINARY=OFF',
    '-DTINT_BUILD_GLSL_VALIDATOR=OFF','-DTINT_BUILD_SPV_READER=OFF',
    '-DTINT_BUILD_TESTS=OFF','-DTINT_BUILD_CMD_TOOLS=OFF','-DDAWN_BUILD_NODE_BINDINGS=ON',
    "-DDAWN_SRC=$src","-DPython3_EXECUTABLE=$py",
    "-DNODE_ADDON_API_DIR=$tools/node-addon-api","-DNODE_API_HEADERS_DIR=$tools/node-api-headers",
    "-DWEBGPU_IDL_PATH=$tools/webgpu-main.idl","-DGO_EXECUTABLE=$tools/go/bin/go.exe"
)
if($Provider -eq 'fsr'){
    $fsr=(Resolve-Path -LiteralPath $FsrDir).ProviderPath
    $header=(Resolve-Path -LiteralPath "$PSScriptRoot/../fsr/LabSr.h").ProviderPath
    $opts+=@("-DDAWN_LAB_SR_LIB=$fsr/LabSr.lib","-DDAWN_LAB_SR_INCLUDE=$(Split-Path -Parent $header)")
}
$opts=@($opts | ForEach-Object { $_.Replace('\','/') })
& cmake -S $PSScriptRoot -B $build @opts 2>&1 |
    Where-Object { $_ -notmatch '^[\s-]*[A-Za-z_][A-Za-z0-9_()]*=' } |
    Set-Content -Encoding utf8NoBOM "$root/configure.log"
if($LASTEXITCODE){
    Select-String -LiteralPath "$root/configure.log" -Pattern '^CMake Error' -Context 0,6
    throw 'CMake configuration failed. Inspect configure.log.'
}
& ninja -C $build -j $Jobs dawn_node
if($LASTEXITCODE){throw 'Dawn Node build failed'}
$sdk=Join-Path $env:WindowsSdkDir "bin\$($env:WindowsSDKVersion.TrimEnd('\'))\x64"
foreach($file in 'dxcompiler.dll','dxil.dll','d3dcompiler_47.dll'){
    Copy-Item -LiteralPath "$sdk/$file" -Destination "$build/dawn"
}
if($Provider -eq 'fsr'){
    Copy-Item -LiteralPath "$fsr/LabSr.dll" -Destination "$build/dawn"
}
Get-FileHash -LiteralPath "$build/dawn/dawn.node"
