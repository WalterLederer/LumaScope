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
Assert-Exists $zoomMetadataPatch
Assert-Exists $fontScalePatch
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
function Replace-SourceAnchor {
    param([string]$Content, [string]$Anchor, [string]$Replacement, [int]$ExpectedCount = 1)
    $count = ([regex]::Matches($Content, [regex]::Escape($Anchor))).Count
    if ($count -ne $ExpectedCount) {
        throw "GPXSee diagnostics source anchor mismatch: expected $ExpectedCount occurrence(s), found $count. Anchor: $Anchor"
    }
    return $Content.Replace($Anchor, $Replacement)
}
function Read-NormalizedSource {
    param([string]$Path)
    $content = [IO.File]::ReadAllText($Path)
    $lf = [string][char]10
    $crlf = [string][char]13 + $lf
    return $content.Replace($crlf, $lf).Replace([string][char]13, $lf)
}
function Write-NormalizedSource {
    param([string]$Path, [string]$Content)
    [IO.File]::WriteAllText($Path, $Content, [Text.UTF8Encoding]::new($false))
}

# GPXSee's TRE subdivision cache must use the TRE level's array index.
# Garmin Worldmap files can contain two distinct levels with the same
# numeric level id (for example L0/B11 and L0/B17). Caching by level id
# aliases those subdivision trees and can return geographically wrong
# or empty results at overview zooms.
$treSource = Join-Path $gpxseeRoot "src\map\IMG\trefile.cpp"
$treSourceContent = Read-NormalizedSource $treSource
$treCacheIndexApplied =
    $treSourceContent.Contains("_subdivs.insert(idx, tree);") -and
    $treSourceContent.Contains("_subdivs.contains(idx)") -and
    $treSourceContent.Contains("_subdivs.value(idx)")
if ($treCacheIndexApplied) {
    Write-Host "GPXSee TRE subdivision cache already uses unique level indexes."
} elseif (
    $treSourceContent.Contains("_subdivs.insert(idx, tree);") -or
    $treSourceContent.Contains("_subdivs.contains(idx)") -or
    $treSourceContent.Contains("_subdivs.value(idx)")
) {
    throw "GPXSee TRE subdivision cache patch is only partially applied. Reset vendor/gpxsee and rerun the build."
} else {
    $treSourceContent = Replace-SourceAnchor $treSourceContent "_subdivs.insert(level.level, tree);" "_subdivs.insert(idx, tree);"
    $treSourceContent = Replace-SourceAnchor $treSourceContent "_subdivs.contains(_levels.at(idx).level)" "_subdivs.contains(idx)"
    $treSourceContent = Replace-SourceAnchor $treSourceContent "_subdivs.value(_levels.at(idx).level)" "_subdivs.value(idx)"
    Write-NormalizedSource $treSource $treSourceContent
    Write-Host "Patched GPXSee TRE subdivision cache to use unique level indexes."
}

$lf = [string][char]10
$tab = [string][char]9
$vectorSource = Join-Path $gpxseeRoot "src\map\IMG\vectortile_img.cpp"
$vectorHeaderContent = Read-NormalizedSource $vectorTileHeader
$vectorSourceContent = Read-NormalizedSource $vectorSource
$headerApplied = $vectorHeaderContent.Contains("diagnosticSubdivisions()")
$sourceApplied = $vectorSourceContent.Contains("VectorTile::_diagnosticSubdivisions")
if ($headerApplied -and $sourceApplied -and $vectorHeaderContent.Contains("diagnosticFallbackBits()") -and $vectorSourceContent.Contains("findSubdivisions(")) {
    # Upgrade an already patched vendor checkout too. Merely changing this
    # build script is not enough because the GPXSee submodule may retain the
    # previously injected fallback implementation between builds.
    $oldFallbackGuard = @'
	QVector<Zoom> levels = tre->zooms();
	bool hasOverviewLevels = false;
	for (int i = 1; i < levels.size(); i++) {
		if (levels.at(i).level() > levels.at(i - 1).level()) {
			hasOverviewLevels = true;
			break;
		}
	}
	if (!hasOverviewLevels)
		return result;
'@
    $newFallbackGuard = @'
	QVector<Zoom> levels = tre->zooms();
	if (levels.isEmpty())
		return result;
'@
    # Match the obsolete guard by its C++ structure rather than exact indentation.
    # Existing vendor checkouts may have different tabs/spaces or line wrapping.
    $oldGuardPattern = '(?s)(QVector<Zoom>\s+levels\s*=\s*tre->zooms\(\);\s*)bool\s+hasOverviewLevels\s*=\s*false\s*;.*?if\s*\(\s*!hasOverviewLevels\s*\)\s*return\s+result\s*;'
    $oldGuardMatches = [regex]::Matches($vectorSourceContent, $oldGuardPattern)
    if ($oldGuardMatches.Count -gt 1) {
        throw "Unexpected number of obsolete Garmin overview fallback guards: $($oldGuardMatches.Count)"
    }
    if ($oldGuardMatches.Count -eq 1) {
        $vectorSourceContent = [regex]::Replace(
            $vectorSourceContent,
            $oldGuardPattern,
            [System.Text.RegularExpressions.MatchEvaluator]{
                param($match)
                return $match.Groups[1].Value + [char]9 + "if (levels.isEmpty())" + [Environment]::NewLine + [char]9 + [char]9 + "return result;"
            },
            [System.Text.RegularExpressions.RegexOptions]::Singleline
        )
        Write-NormalizedSource $vectorSource $vectorSourceContent
        Write-Host "Updated GPXSee overview fallback for single-level TRE files."
    } elseif ($vectorSourceContent.Contains("bool hasOverviewLevels = false;")) {
        $guardIndex = $vectorSourceContent.IndexOf("bool hasOverviewLevels = false;")
        $contextStart = [Math]::Max(0, $guardIndex - 160)
        $contextLength = [Math]::Min(700, $vectorSourceContent.Length - $contextStart)
        $guardContext = $vectorSourceContent.Substring($contextStart, $contextLength)
        throw "The obsolete Garmin overview fallback guard has an unrecognized structure. No vendor reset is required; inspect this source excerpt:`n$guardContext"
    } else {
        Write-Host "GPXSee IMG render diagnostics and overview fallback already up to date."
    }
} elseif ($headerApplied -and $sourceApplied) {
    $vectorHeaderContent = Replace-SourceAnchor $vectorHeaderContent @'
	static std::atomic<quint64> _diagnosticPoints;
'@ @'
	static std::atomic<quint64> _diagnosticPoints;
	static std::atomic<int> _diagnosticFallbackBits;
	static std::atomic<int> _diagnosticFallbackLevel;
	static int diagnosticFallbackBits();
	static int diagnosticFallbackLevel();
'@
    $vectorSourceContent = Replace-SourceAnchor $vectorSourceContent '#include "vectortile_img.h"' ('#include "vectortile_img.h"' + $lf + '#include <algorithm>')
    $vectorSourceContent = Replace-SourceAnchor $vectorSourceContent 'std::atomic<quint64> VectorTile::_diagnosticPoints{0};' @'
std::atomic<quint64> VectorTile::_diagnosticPoints{0};
std::atomic<int> VectorTile::_diagnosticFallbackBits{-1};
std::atomic<int> VectorTile::_diagnosticFallbackLevel{-1};
'@
    $vectorSourceContent = Replace-SourceAnchor $vectorSourceContent ($tab + "_diagnosticPoints = 0;") ($tab + "_diagnosticPoints = 0;" + $lf + $tab + "_diagnosticFallbackBits = -1;" + $lf + $tab + "_diagnosticFallbackLevel = -1;")
    $vectorSourceContent = Replace-SourceAnchor $vectorSourceContent 'quint64 VectorTile::diagnosticPoints() {return _diagnosticPoints.load();}' @'
quint64 VectorTile::diagnosticPoints() {return _diagnosticPoints.load();}
int VectorTile::diagnosticFallbackBits() {return _diagnosticFallbackBits.load();}
int VectorTile::diagnosticFallbackLevel() {return _diagnosticFallbackLevel.load();}

static QList<SubDiv*> findSubdivisions(TREFile *tre, QFile *file,
  const RectC &rect, const Zoom &zoom)
{
	QList<SubDiv*> result = tre->subdivs(file, rect, zoom);
	if (!result.isEmpty())
		return result;

	QVector<Zoom> levels = tre->zooms();
	if (levels.isEmpty())
		return result;

	std::stable_sort(levels.begin(), levels.end(), [&zoom](const Zoom &left,
	  const Zoom &right) {
		const int leftDistance = qAbs(static_cast<int>(left.bits())
		  - static_cast<int>(zoom.bits()));
		const int rightDistance = qAbs(static_cast<int>(right.bits())
		  - static_cast<int>(zoom.bits()));
		if (leftDistance != rightDistance)
			return leftDistance < rightDistance;
		return left.bits() > right.bits();
	});

	for (int i = 0; i < levels.size(); i++) {
		const Zoom &candidate = levels.at(i);
		if (candidate.bits() == zoom.bits()
		  && candidate.level() == zoom.level())
			continue;
		QList<SubDiv*> candidateResult = tre->subdivs(file, rect, candidate);
		if (!candidateResult.isEmpty()) {
			VectorTile::_diagnosticFallbackBits = candidate.bits();
			VectorTile::_diagnosticFallbackLevel = candidate.level();
			return candidateResult;
		}
	}
	return result;
}
'@
    $subdivAnchor = $tab + "QList<SubDiv*> subdivs = _tre->subdivs(file, rect, zoom);"
    $subdivReplacement = $tab + "QList<SubDiv*> subdivs = findSubdivisions(_tre, file, rect, zoom);"
    $vectorSourceContent = Replace-SourceAnchor $vectorSourceContent $subdivAnchor $subdivReplacement 2
    Write-NormalizedSource $vectorTileHeader $vectorHeaderContent
    Write-NormalizedSource $vectorSource $vectorSourceContent
    Write-Host "Upgraded existing GPXSee diagnostics with populated overview-level fallback."
} elseif ($headerApplied -or $sourceApplied) {
    throw "GPXSee IMG render diagnostics are only partially applied. Reset vendor/gpxsee and rerun the build."
} else {
    $vectorHeaderContent = Replace-SourceAnchor $vectorHeaderContent '#include "demfile.h"' ('#include "demfile.h"' + $lf + '#include <atomic>')
    $vectorHeaderContent = Replace-SourceAnchor $vectorHeaderContent ($tab + "bool hasDem() const {return _dem != 0;}") @'
	bool hasDem() const {return _dem != 0;}
	static void resetDiagnostics();
	static quint64 diagnosticSubdivisions();
	static quint64 diagnosticPolygons();
	static quint64 diagnosticLines();
	static quint64 diagnosticPoints();
	static int diagnosticFallbackBits();
	static int diagnosticFallbackLevel();

	static std::atomic<quint64> _diagnosticSubdivisions;
	static std::atomic<quint64> _diagnosticPolygons;
	static std::atomic<quint64> _diagnosticLines;
	static std::atomic<quint64> _diagnosticPoints;
	static std::atomic<int> _diagnosticFallbackBits;
	static std::atomic<int> _diagnosticFallbackLevel;
'@
    $vectorSourceContent = Replace-SourceAnchor $vectorSourceContent '#include "vectortile_img.h"' ('#include "vectortile_img.h"' + $lf + '#include <algorithm>')
    $vectorSourceContent = Replace-SourceAnchor $vectorSourceContent ("using namespace IMG;" + $lf) @'
using namespace IMG;

std::atomic<quint64> VectorTile::_diagnosticSubdivisions{0};
std::atomic<quint64> VectorTile::_diagnosticPolygons{0};
std::atomic<quint64> VectorTile::_diagnosticLines{0};
std::atomic<quint64> VectorTile::_diagnosticPoints{0};
std::atomic<int> VectorTile::_diagnosticFallbackBits{-1};
std::atomic<int> VectorTile::_diagnosticFallbackLevel{-1};

void VectorTile::resetDiagnostics()
{
	_diagnosticSubdivisions = 0;
	_diagnosticPolygons = 0;
	_diagnosticLines = 0;
	_diagnosticPoints = 0;
	_diagnosticFallbackBits = -1;
	_diagnosticFallbackLevel = -1;
}

quint64 VectorTile::diagnosticSubdivisions() {return _diagnosticSubdivisions.load();}
quint64 VectorTile::diagnosticPolygons() {return _diagnosticPolygons.load();}
quint64 VectorTile::diagnosticLines() {return _diagnosticLines.load();}
quint64 VectorTile::diagnosticPoints() {return _diagnosticPoints.load();}
int VectorTile::diagnosticFallbackBits() {return _diagnosticFallbackBits.load();}
int VectorTile::diagnosticFallbackLevel() {return _diagnosticFallbackLevel.load();}

static QList<SubDiv*> findSubdivisions(TREFile *tre, QFile *file,
  const RectC &rect, const Zoom &zoom)
{
	QList<SubDiv*> result = tre->subdivs(file, rect, zoom);
	if (!result.isEmpty())
		return result;

	QVector<Zoom> levels = tre->zooms();
	if (levels.isEmpty())
		return result;

	std::stable_sort(levels.begin(), levels.end(), [&zoom](const Zoom &left,
	  const Zoom &right) {
		const int leftDistance = qAbs(static_cast<int>(left.bits())
		  - static_cast<int>(zoom.bits()));
		const int rightDistance = qAbs(static_cast<int>(right.bits())
		  - static_cast<int>(zoom.bits()));
		if (leftDistance != rightDistance)
			return leftDistance < rightDistance;
		return left.bits() > right.bits();
	});

	for (int i = 0; i < levels.size(); i++) {
		const Zoom &candidate = levels.at(i);
		if (candidate.bits() == zoom.bits()
		  && candidate.level() == zoom.level())
			continue;
		QList<SubDiv*> candidateResult = tre->subdivs(file, rect, candidate);
		if (!candidateResult.isEmpty()) {
			VectorTile::_diagnosticFallbackBits = candidate.bits();
			VectorTile::_diagnosticFallbackLevel = candidate.level();
			return candidateResult;
		}
	}
	return result;
}
'@
    $polysHandleAnchor = $tab + "SubFile::Handle *rgnHdl = 0, *lblHdl = 0, *netHdl = 0, *nodHdl = 0,"
    $polysHandleInsert = $tab + "const int polygonStart = polygons->size();" + $lf + $tab + "const int lineStart = lines ? lines->size() : 0;" + $lf + $polysHandleAnchor
    $vectorSourceContent = Replace-SourceAnchor $vectorSourceContent $polysHandleAnchor $polysHandleInsert
    $subdivAnchor = $tab + "QList<SubDiv*> subdivs = _tre->subdivs(file, rect, zoom);"
    $subdivInsert = $tab + "QList<SubDiv*> subdivs = findSubdivisions(_tre, file, rect, zoom);" + $lf + $tab + "_diagnosticSubdivisions.fetch_add(static_cast<quint64>(subdivs.size()));"
    $vectorSourceContent = Replace-SourceAnchor $vectorSourceContent $subdivAnchor $subdivInsert 2
    $vectorSourceContent = Replace-SourceAnchor $vectorSourceContent ($tab + "delete rgnHdl; delete lblHdl; delete netHdl; delete nodHdl; delete nodHdl2;") @'
	_diagnosticPolygons.fetch_add(static_cast<quint64>(polygons->size() - polygonStart));
	if (lines)
		_diagnosticLines.fetch_add(static_cast<quint64>(lines->size() - lineStart));
	delete rgnHdl; delete lblHdl; delete netHdl; delete nodHdl; delete nodHdl2;
'@
    $pointHandleAnchor = $tab + "SubFile::Handle *rgnHdl = 0, *lblHdl = 0;" + $lf
    $pointHandleInsert = $tab + "const int pointStart = points->size();" + $lf + $pointHandleAnchor
    $vectorSourceContent = Replace-SourceAnchor $vectorSourceContent $pointHandleAnchor $pointHandleInsert
    $pointEndAnchor = $tab + "delete rgnHdl; delete lblHdl;" + $lf + "}" + $lf + $lf + "void VectorTile::elevations"
    $pointEndInsert = $tab + "_diagnosticPoints.fetch_add(static_cast<quint64>(points->size() - pointStart));" + $lf + $pointEndAnchor
    $vectorSourceContent = Replace-SourceAnchor $vectorSourceContent $pointEndAnchor $pointEndInsert
    Write-NormalizedSource $vectorTileHeader $vectorHeaderContent
    Write-NormalizedSource $vectorSource $vectorSourceContent
    Write-Host "Applied GPXSee IMG render diagnostics using verified source anchors."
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
