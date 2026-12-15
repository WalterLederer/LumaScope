param(
    [string]$QtRoot = "C:\Qt\6.12.0\mingw_64",
    [string]$MinGWRoot = "C:\Qt\Tools\mingw1310_64",
    [ValidateSet("Debug", "Release", "RelWithDebInfo", "MinSizeRel")]
    [string]$BuildType = "Release",
    [string]$CMakeExe = "C:\Program Files\Microsoft Visual Studio\2022\Enterprise\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin\cmake.exe",
    [string]$Generator = "MinGW Makefiles",
    [string]$GitBashExe = "C:\Program Files\Git\bin\bash.exe"
)

$ErrorActionPreference = "Stop"
git config --global core.longpaths true

function Assert-Exists {
    param([Parameter(Mandatory = $true)][string]$PathToCheck)
    if (-not (Test-Path $PathToCheck)) {
        throw "Required path does not exist: $PathToCheck"
    }
}


Assert-Exists $GitBashExe

$gitBin = Split-Path -Parent $GitBashExe
$gitUsrBin = Join-Path (Split-Path -Parent $gitBin) 'usr\bin'

# Git Bash muss vor WindowsApps stehen.
$pathEntries = @($gitBin, $gitUsrBin, "$QtRoot\bin", "$MinGWRoot\bin") + ($env:PATH -split ';' | Where-Object { $_ })
$env:PATH = ($pathEntries | Select-Object -Unique) -join ';'

$resolvedBash = (Get-Command bash.exe -ErrorAction Stop).Source

if ($resolvedBash -ne $GitBashExe) {
    throw "Wrong Bash executable resolved: $resolvedBash"
}

Write-Host "Using Git Bash: $resolvedBash"

$projectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = [IO.Path]::GetFullPath((Join-Path $projectRoot "..\.."))
$defaultSdkRoot = Join-Path $env:LOCALAPPDATA "LumaScope\OsmAnd-SDK"
if (-not (Test-Path $defaultSdkRoot)) {
    $defaultSdkRoot = Join-Path (Split-Path -Parent $repoRoot) "OsmAnd-SDK"
}
$sdkRoot = if ($env:LUMASCOPE_OSMAND_SDK_ROOT) {
    [IO.Path]::GetFullPath($env:LUMASCOPE_OSMAND_SDK_ROOT)
} else {
    [IO.Path]::GetFullPath($defaultSdkRoot)
}
$vendorRoot = Join-Path $sdkRoot "vendor\osmand"
Write-Host "Using OsmAnd SDK: $sdkRoot"

$sdkRevision = ((& git -C $sdkRoot rev-parse --short=12 HEAD 2>$null) | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($sdkRevision)) {
    throw "Could not determine the Git revision of the OsmAnd SDK checkout: $sdkRoot"
}
$sdkWorkingTree = (& git -C $sdkRoot status --porcelain 2>$null)
if ($LASTEXITCODE -ne 0) {
    throw "Could not inspect the OsmAnd SDK working tree: $sdkRoot"
}
if ($sdkWorkingTree) { $sdkRevision = "$sdkRevision-dirty" }
Write-Host "Using OsmAnd SDK revision: $sdkRevision"
$buildRoot = Join-Path $projectRoot "build"

Assert-Exists $projectRoot
Assert-Exists $sdkRoot
Assert-Exists $vendorRoot
Assert-Exists (Join-Path $vendorRoot "core\CMakeLists.txt")
Assert-Exists (Join-Path $vendorRoot "core-legacy\CMakeLists.txt")
Assert-Exists $QtRoot
Assert-Exists $MinGWRoot
Assert-Exists $CMakeExe

New-Item -ItemType Directory -Force -Path $buildRoot | Out-Null


& $CMakeExe `
    -S $projectRoot `
    -B $buildRoot `
    -G $Generator `
    "-DCMAKE_BUILD_TYPE=$BuildType" `
    "-DCMAKE_PREFIX_PATH=$QtRoot" `
    "-DCMAKE_C_COMPILER=$MinGWRoot\bin\gcc.exe" `
    "-DCMAKE_CXX_COMPILER=$MinGWRoot\bin\g++.exe" `
    "-DQT_ROOT=$QtRoot" `
    "-DMINGW_ROOT=$MinGWRoot" `
    "-DOSMAND_VENDOR_ROOT=$vendorRoot" `
    "-DLUMASCOPE_OSMAND_SDK_REVISION=$sdkRevision"
if ($LASTEXITCODE -ne 0) {
    throw "CMake configure failed with exit code $LASTEXITCODE"
}

& $CMakeExe --build $buildRoot --config $BuildType --target osmand_render_helper osmand_search_helper osmand_native_widget osmand_atlas_frame_poc osmand_atlas_render_helper osmand_atlas_offscreen_context_poc osmand_atlas_offscreen_renderer_poc osmand_atlas_render_service osmand_atlas_render_service_poc

if ($LASTEXITCODE -ne 0) {
    throw "CMake build failed with exit code $LASTEXITCODE"
}

$atlasHelper = Join-Path $projectRoot 'dist\osmand_atlas_render_helper.exe'
$atlasVersionOutput = (& $atlasHelper --version 2>&1 | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or $atlasVersionOutput -notmatch 'Helper ([0-9]+\.[0-9]+)') {
    throw "Could not read the built Atlas helper version: $atlasVersionOutput"
}
Write-Host "Helper version: $($Matches[1]) (OsmAnd SDK $sdkRevision)"
Write-Host "Helper built at: $(Join-Path $projectRoot 'dist\osmand_render_helper.exe')"
Write-Host "Atlas frame POC built at: $(Join-Path $projectRoot 'dist\osmand_atlas_frame_poc.exe')"
Write-Host "Atlas offscreen context POC built at: $(Join-Path $projectRoot 'dist\osmand_atlas_offscreen_context_poc.exe')"
Write-Host "Atlas offscreen renderer POC built at: $(Join-Path $projectRoot 'dist\osmand_atlas_offscreen_renderer_poc.exe')"
Write-Host "Atlas render service POC built at: $(Join-Path $projectRoot 'dist\osmand_atlas_render_service_poc.exe')"
Write-Host "Persistent Atlas helper built at: $(Join-Path $projectRoot 'dist\osmand_atlas_render_helper.exe')"
if (Test-Path (Join-Path $projectRoot 'dist\osmand_native_widget.dll')) {
    Write-Host "Native widget built at: $(Join-Path $projectRoot 'dist\osmand_native_widget.dll')"
}
if (Test-Path (Join-Path $projectRoot 'dist\libosmand_native_widget.dll')) {
    Write-Host "Native widget built at: $(Join-Path $projectRoot 'dist\libosmand_native_widget.dll')"
}
