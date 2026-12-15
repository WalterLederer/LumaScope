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
& $git.Source -C $repoRoot submodule sync -- vendor/gpxsee
if ($LASTEXITCODE -ne 0) { throw "Could not synchronize the maintained GPXSee submodule URL." }
& $git.Source -C $repoRoot submodule update --init --recursive -- vendor/gpxsee
if ($LASTEXITCODE -ne 0) { throw "Could not initialize the pinned GPXSee source submodule." }

Assert-Exists (Join-Path $gpxseeRoot "src\map\imgmap.cpp")
$treSource = Join-Path $gpxseeRoot "src\map\IMG\trefile.cpp"
$mapDataHeader = Join-Path $gpxseeRoot "src\map\IMG\mapdata_img.h"
$imgMapHeader = Join-Path $gpxseeRoot "src\map\imgmap.h"
$imgStyleSource = Join-Path $gpxseeRoot "src\map\IMG\style_img.cpp"
$vectorTileHeader = Join-Path $gpxseeRoot "src\map\IMG\vectortile_img.h"
$vectorSource = Join-Path $gpxseeRoot "src\map\IMG\vectortile_img.cpp"

# All LumaScope-specific Garmin changes are maintained in WalterLederer/GPXSee.
# The build must consume the pinned submodule source without modifying it.
$requiredSourceMarkers = @(
    @{ Path = $treSource; Marker = "_subdivs.insert(idx, tree);"; Feature = "TRE subdivision cache indexed by level position" },
    @{ Path = $treSource; Marker = "_subdivs.contains(idx)"; Feature = "TRE subdivision cache lookup by level position" },
    @{ Path = $treSource; Marker = "_subdivs.value(idx)"; Feature = "TRE subdivision cache retrieval by level position" },
    @{ Path = $mapDataHeader; Marker = "zoomLevels() const {return _zooms;}"; Feature = "IMG zoom metadata API" },
    @{ Path = $imgMapHeader; Marker = "zoomLevels() const {return _data.first()->zoomLevels();}"; Feature = "IMGMap zoom metadata API" },
    @{ Path = $imgStyleSource; Marker = "pixelSizeFont(static_cast<int>(16 * ratio + 0.5))"; Feature = "IMG font scaling" },
    @{ Path = $vectorTileHeader; Marker = "diagnosticFallbackBits()"; Feature = "IMG fallback diagnostics API" },
    @{ Path = $vectorSource; Marker = "findSubdivisions("; Feature = "IMG subdivision zoom fallback" },
    @{ Path = $vectorSource; Marker = "_diagnosticSubdivisions.fetch_add"; Feature = "IMG subdivision diagnostics" },
    @{ Path = $vectorSource; Marker = "_diagnosticPoints.fetch_add"; Feature = "IMG point diagnostics" }
)
foreach ($check in $requiredSourceMarkers) {
    if (-not (Select-String -LiteralPath $check.Path -SimpleMatch -Pattern $check.Marker -Quiet)) {
        throw "The pinned GPXSee source is missing required Garmin integration: $($check.Feature). Update vendor/gpxsee to WalterLederer/GPXSee."
    }
}
Write-Host "Verified LumaScope Garmin integration in the pinned GPXSee fork."
Assert-Exists $QtRoot
Assert-Exists (Join-Path $MinGWRoot "bin\g++.exe")
Assert-Exists $CMakeExe
$pathEntries = @("$QtRoot\bin", "$MinGWRoot\bin") + ($env:PATH -split ';' | Where-Object { $_ })
$env:PATH = ($pathEntries | Select-Object -Unique) -join ';'

# Find the zlib development files shipped with the MinGW toolchain.
# ZLIB_ROOT must point at the target sysroot (not the MinGW installation root):
# recent Qt MinGW kits keep headers and import libraries under
# <mingw>\x86_64-w64-mingw32\include and \lib.
$zlibRoots = @(
    (Join-Path $MinGWRoot "x86_64-w64-mingw32"),
    $MinGWRoot,
    $QtRoot
) | Select-Object -Unique

$zlibInclude = $null
$zlibLibrary = $null
$zlibLibraryNames = @("libz.dll.a", "libz.a", "zlib1.dll.a", "zlib.lib", "zlibstatic.lib")
foreach ($root in $zlibRoots) {
    $includeCandidates = @(
        (Join-Path $root "include"),
        (Join-Path $root "include\zlib")
    )
    foreach ($include in $includeCandidates) {
        if (Test-Path -LiteralPath (Join-Path $include "zlib.h") -PathType Leaf) {
            $zlibInclude = $include
            break
        }
    }
    $libraryDirectories = @(
        (Join-Path $root "lib"),
        (Join-Path $root "lib64"),
        (Join-Path $root "lib\gcc")
    )
    foreach ($directory in $libraryDirectories) {
        foreach ($name in $zlibLibraryNames) {
            $candidate = Join-Path $directory $name
            if (Test-Path -LiteralPath $candidate -PathType Leaf) {
                $zlibLibrary = $candidate
                break
            }
        }
        if ($zlibLibrary) { break }
    }
    if ($zlibInclude -and $zlibLibrary) { break }
}

if (-not $zlibInclude -or -not $zlibLibrary) {
    throw @"
Could not locate the zlib development files required by GPXSee.
Expected zlib.h and a MinGW-compatible zlib import/static library under:
  $MinGWRoot
  $MinGWRoot\x86_64-w64-mingw32
Install the zlib development package for the Qt MinGW 64-bit toolchain, then rerun this build.
"@
}
Write-Host "Using zlib headers: $zlibInclude"
Write-Host "Using zlib library: $zlibLibrary"
New-Item -ItemType Directory -Force -Path $buildRoot | Out-Null
New-Item -ItemType Directory -Force -Path $distDir | Out-Null

$cmakeArgs = @(
    "-S", $projectRoot, "-B", $buildRoot, "-G", $Generator,
    "-DCMAKE_BUILD_TYPE=$BuildType", "-DCMAKE_PREFIX_PATH=$QtRoot",
    "-DCMAKE_CXX_COMPILER=$MinGWRoot\bin\g++.exe",
    "-DQT_ROOT=$QtRoot", "-DMINGW_ROOT=$MinGWRoot",
    "-DGPXSEE_ROOT=$gpxseeRoot", "-DDIST_DIR=$distDir",
    "-DZLIB_INCLUDE_DIR=$(([IO.Path]::GetFullPath($zlibInclude)) -replace '\\', '/')",
    "-DZLIB_LIBRARY=$(([IO.Path]::GetFullPath($zlibLibrary)) -replace '\\', '/')"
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
