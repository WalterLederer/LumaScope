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
$zoomMetadataPatch = Join-Path $projectRoot "patches\gpxsee-img-zoom-levels.patch"
$fontScalePatch = Join-Path $projectRoot "patches\gpxsee-img-font-scale.patch"
$renderDiagnosticsPatch = Join-Path $projectRoot "patches\gpxsee-img-render-diagnostics.patch"
Assert-Exists $zoomMetadataPatch
Assert-Exists $fontScalePatch
Assert-Exists $renderDiagnosticsPatch
$mapDataHeader = Join-Path $gpxseeRoot "src\map\IMG\mapdata_img.h"
$imgMapHeader = Join-Path $gpxseeRoot "src\map\imgmap.h"
$imgStyleSource = Join-Path $gpxseeRoot "src\map\IMG\style_img.cpp"
$vectorTileHeader = Join-Path $gpxseeRoot "src\map\IMG\vectortile_img.h"
$hasMapDataZoomMetadataApi = Select-String -LiteralPath $mapDataHeader -Pattern 'zoomLevels\(\) const' -Quiet
$hasImgMapZoomMetadataApi = Select-String -LiteralPath $imgMapHeader -Pattern 'zoomLevels\(\) const' -Quiet
if (-not $hasMapDataZoomMetadataApi -or -not $hasImgMapZoomMetadataApi) {
    if ($hasMapDataZoomMetadataApi -or $hasImgMapZoomMetadataApi) {
        throw "The GPXSee IMG zoom metadata patch is only partially applied. Reset vendor/gpxsee and rerun the build."
    }
    & $git.Source -C $gpxseeRoot apply --whitespace=nowarn $zoomMetadataPatch
    if ($LASTEXITCODE -ne 0) { throw "Could not apply the GPXSee IMG zoom metadata patch." }
}
$hasRenderDiagnosticsPatch = Select-String -LiteralPath $vectorTileHeader -Pattern 'diagnosticSubdivisions\(\)' -Quiet
if (-not $hasRenderDiagnosticsPatch) {
    & $git.Source -C $gpxseeRoot apply --ignore-whitespace --whitespace=nowarn $renderDiagnosticsPatch
    if ($LASTEXITCODE -ne 0) { throw "Could not apply the GPXSee IMG render diagnostics patch." }
}
$hasFontScalePatch = Select-String -LiteralPath $imgStyleSource -Pattern 'pixelSizeFont\(static_cast<int>\(16 \* ratio \+ 0\.5\)\)' -Quiet
if (-not $hasFontScalePatch) {
    & $git.Source -C $gpxseeRoot apply --whitespace=nowarn $fontScalePatch
    if ($LASTEXITCODE -ne 0) { throw "Could not apply the GPXSee IMG font scaling patch." }
}
Assert-Exists $QtRoot
Assert-Exists (Join-Path $MinGWRoot "bin\g++.exe")
Assert-Exists $CMakeExe
$env:PATH = "$QtRoot\bin;$MinGWRoot\bin;$env:PATH"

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
