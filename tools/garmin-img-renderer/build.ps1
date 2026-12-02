param(
    [string]$QtRoot = "C:\Qt\6.12.0\mingw_64",
    [string]$MinGWRoot = "C:\Qt\Tools\mingw1310_64",
    [ValidateSet("Debug", "Release", "RelWithDebInfo", "MinSizeRel")]
    [string]$BuildType = "Release",
    [string]$CMakeExe = "C:\Program Files\Microsoft Visual Studio\2022\Enterprise\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin\cmake.exe",
    [string]$Generator = "MinGW Makefiles"
)

$ErrorActionPreference = "Stop"
function Assert-Exists {
    param([Parameter(Mandatory = $true)][string]$PathToCheck)
    if (-not (Test-Path -LiteralPath $PathToCheck)) { throw "Required path does not exist: $PathToCheck" }
}

$projectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = [IO.Path]::GetFullPath((Join-Path $projectRoot "..\.."))
$gpxseeRoot = Join-Path $repoRoot "vendor\gpxsee"
$distDir = Join-Path $repoRoot "tools\osmand_render_helper_native\dist"
$buildRoot = Join-Path $projectRoot "build"
$git = Get-Command "git.exe" -ErrorAction SilentlyContinue
if (-not $git -or -not $git.Source) { throw "git.exe is required to initialize the pinned GPXSee submodule." }
& $git.Source -C $repoRoot submodule update --init --recursive -- vendor/gpxsee
if ($LASTEXITCODE -ne 0) { throw "Could not initialize the pinned GPXSee source submodule." }

Assert-Exists (Join-Path $gpxseeRoot "src\map\imgmap.cpp")
Assert-Exists $QtRoot
Assert-Exists (Join-Path $MinGWRoot "bin\g++.exe")
Assert-Exists $CMakeExe
$env:PATH = "$QtRoot\bin;$MinGWRoot\bin;$env:PATH"
New-Item -ItemType Directory -Force -Path $buildRoot | Out-Null
New-Item -ItemType Directory -Force -Path $distDir | Out-Null

$cmakeArgs = @(
    "-S", $projectRoot, "-B", $buildRoot, "-G", $Generator,
    "-DCMAKE_BUILD_TYPE=$BuildType", "-DCMAKE_PREFIX_PATH=$QtRoot",
    "-DCMAKE_CXX_COMPILER=$MinGWRoot\bin\g++.exe",
    "-DQT_ROOT=$QtRoot", "-DMINGW_ROOT=$MinGWRoot",
    "-DGPXSEE_ROOT=$gpxseeRoot", "-DDIST_DIR=$distDir", "-DZLIB_ROOT=$MinGWRoot"
)
& $CMakeExe @cmakeArgs
if ($LASTEXITCODE -ne 0) { throw "Garmin IMG renderer CMake configuration failed with exit code $LASTEXITCODE." }
& $CMakeExe --build $buildRoot --config $BuildType --target garmin_img_render_helper
if ($LASTEXITCODE -ne 0) { throw "Garmin IMG renderer build failed with exit code $LASTEXITCODE." }

$helper = Join-Path $distDir "garmin_img_render_helper.exe"
Assert-Exists $helper
$version = (& $helper --version 2>&1 | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or $version -notmatch "^Garmin IMG Helper 0\.1") { throw "Garmin IMG renderer version check failed: $version" }
Write-Host "Garmin IMG renderer built successfully:"
Write-Host "  GPXSee source: $gpxseeRoot"
Write-Host "  Helper:        $helper"
Write-Host "  Version:       $version"
