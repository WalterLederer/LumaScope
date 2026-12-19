#requires -Version 7.0
[CmdletBinding()]
param(
    [string]$BuildDirectory = $env:LUMASCOPE_VALHALLA_BUILD,
    [string]$Destination = (Join-Path $PSScriptRoot 'stage\helpers')
)

$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($BuildDirectory)) {
    $BuildDirectory = Join-Path (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))) 'Valhalla\build-release'
}

if (-not (Test-Path -LiteralPath $BuildDirectory -PathType Container)) {
    throw "Valhalla build directory not found: $BuildDirectory. Set LUMASCOPE_VALHALLA_BUILD to the local Valhalla build-release directory."
}

$buildRoot = (Resolve-Path -LiteralPath $BuildDirectory).Path

# Identify the source tree recorded in this CMake build directory. This makes
# it visible in the build log which checkout is actually used for compilation.
$cmakeCache = Join-Path $buildRoot 'CMakeCache.txt'
if (Test-Path -LiteralPath $cmakeCache -PathType Leaf) {
    $sourceEntry = Select-String -LiteralPath $cmakeCache -Pattern '^CMAKE_HOME_DIRECTORY:INTERNAL=' | Select-Object -First 1
    if ($sourceEntry) {
        Write-Host "Valhalla source: $($sourceEntry.Line.Substring('CMAKE_HOME_DIRECTORY:INTERNAL='.Length))" -ForegroundColor Cyan
    }
}

# Register the helper source tracked in LumaScope with the existing Valhalla
# CMake build. The project include hook adds/replaces the target after Valhalla
# has defined its library targets, without editing the external Valhalla checkout.
$sourceDirectory = Split-Path -Parent $buildRoot
$valhallaSource = $null
if (Test-Path -LiteralPath $cmakeCache -PathType Leaf) {
    $sourceEntry = Select-String -LiteralPath $cmakeCache -Pattern '^CMAKE_HOME_DIRECTORY:INTERNAL=' | Select-Object -First 1
    if ($sourceEntry) {
        $valhallaSource = $sourceEntry.Line.Substring('CMAKE_HOME_DIRECTORY:INTERNAL='.Length)
    }
}
if ([string]::IsNullOrWhiteSpace($valhallaSource) -or -not (Test-Path -LiteralPath $valhallaSource -PathType Container)) {
    throw "Could not determine Valhalla source directory from '$cmakeCache'."
}

# Do not silently build the helper against an unpinned external checkout.
# The CMake build directory must have been configured from this repository's
# exact Valhalla submodule revision.
$repositoryRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$forkSource = Join-Path $repositoryRoot 'vendor\valhalla'
if (-not (Test-Path -LiteralPath $forkSource -PathType Container)) {
    throw "Valhalla source submodule is missing: $forkSource. Run 'git submodule update --init --recursive -- vendor/valhalla'."
}
$expectedSource = (Resolve-Path -LiteralPath $forkSource).Path.TrimEnd('\')
$actualSource = (Resolve-Path -LiteralPath $valhallaSource).Path.TrimEnd('\\')
if (-not [string]::Equals($actualSource, $expectedSource, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Valhalla build directory '$buildRoot' is configured for '$actualSource', not the pinned LumaScope submodule '$expectedSource'. Reconfigure a build directory from vendor/valhalla before staging the helper."
}

$helperSource = (Join-Path $PSScriptRoot 'src\lumascope_route_helper.cpp').Replace('\', '/')
$cmakeHook = (Join-Path $PSScriptRoot 'cmake\LumaScopeValhallaHelper.cmake').Replace('\', '/')
if (-not (Test-Path -LiteralPath $helperSource -PathType Leaf)) {
    throw "LumaScope Valhalla helper source not found: $helperSource"
}
if (-not (Test-Path -LiteralPath $cmakeHook -PathType Leaf)) {
    throw "LumaScope Valhalla CMake hook not found: $cmakeHook"
}

# The staging script copies the required runtime DLLs itself. Disable vcpkg's
# post-build app-local copy: it otherwise overwrites DLLs beside the helper
# and fails when LumaScope is running and has loaded (for example) spatialite.dll.
& cmake -S $valhallaSource -B $buildRoot "-DCMAKE_PROJECT_valhalla_INCLUDE=$cmakeHook" "-DLUMASCOPE_VALHALLA_HELPER_SOURCE=$helperSource" "-DVCPKG_APPLOCAL_DEPS=OFF"
if ($LASTEXITCODE -ne 0) {
    throw "Valhalla CMake configuration failed (exit code $LASTEXITCODE)."
}

# Let CMake decide whether compilation/linking is necessary. Do not delete the
# existing executable: an up-to-date target must remain untouched.
$helper = Join-Path $buildRoot 'Release\valhalla_route_helper.exe'
$previousHelper = if (Test-Path -LiteralPath $helper -PathType Leaf) { Get-Item -LiteralPath $helper } else { $null }

& cmake --build $buildRoot --config Release --target valhalla_route_helper --parallel 8
$buildExitCode = $LASTEXITCODE
if ($buildExitCode -ne 0) {
    throw "Valhalla helper build failed (cmake exit code $buildExitCode)."
}

if (-not (Test-Path -LiteralPath $helper -PathType Leaf)) {
    throw "Valhalla route helper build completed but the executable is missing: $helper"
}

$builtHelper = Get-Item -LiteralPath $helper
if ($null -eq $previousHelper -or $builtHelper.LastWriteTimeUtc -gt $previousHelper.LastWriteTimeUtc) {
    Write-Host "Valhalla helper was rebuilt: $($builtHelper.LastWriteTime.ToString('dd.MM.yyyy, HH:mm:ss.fff'))" -ForegroundColor Green
}
else {
    Write-Host "Valhalla helper is up to date; no rebuild was needed." -ForegroundColor DarkGray
}

# Use the exact vcpkg installation and triplet recorded by CMake. The
# installed tree may live outside the current build directory (for example,
# when a build directory was moved or reused), so deriving it from $buildRoot
# can silently select a different dependency set.
$cacheLines = Get-Content -LiteralPath $cmakeCache
$installedDirEntry = $cacheLines |
    Where-Object { $_ -match '^VCPKG_INSTALLED_DIR:[^=]*=(.*)
# Stage DLLs from the existing Release configuration. This matches the
# Valhalla libraries already built in the user's shared build directory.
$runtimeDirectories = @(
    (Join-Path $buildRoot 'Release'),
    $vcpkgRuntime
) | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Container) } | Select-Object -Unique

if ($runtimeDirectories.Count -lt 2) {
    throw "Valhalla runtime DLL directories were not found under '$buildRoot'. Expected the Release and vcpkg runtime directories."
}

$destinationPath = [IO.Path]::GetFullPath($Destination)
New-Item -ItemType Directory -Path $destinationPath -Force | Out-Null

# Start with a clean staging directory so DLLs from an older Valhalla build
# cannot remain beside the newly staged helper.
Get-ChildItem -LiteralPath $destinationPath -Force | Remove-Item -Recurse -Force
Copy-Item -LiteralPath $helper -Destination (Join-Path $destinationPath 'valhalla_route_helper.exe') -Force

$copiedDlls = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
foreach ($directory in $runtimeDirectories) {
    foreach ($dll in Get-ChildItem -LiteralPath $directory -Filter '*.dll' -File) {
        $target = Join-Path $destinationPath $dll.Name
        if ($copiedDlls.Add($dll.Name)) {
            Copy-Item -LiteralPath $dll.FullName -Destination $target -Force
        }
        else {
            # A DLL already present beside the Release helper is the
            # selected runtime copy. The vcpkg directory is a fallback for
            # missing DLL names, not a second source from which to overwrite
            # or warn about expected duplicate names.
        }
    }
}

if (-not (Test-Path -LiteralPath (Join-Path $destinationPath 'valhalla_route_helper.exe') -PathType Leaf)) {
    throw 'Valhalla helper staging verification failed.'
}

Write-Host 'Valhalla helper runtime staged:'
Write-Host "  Build:       $buildRoot"
Write-Host "  Helper:      $((Get-Item (Join-Path $destinationPath 'valhalla_route_helper.exe')).Length) bytes"
Write-Host "  Destination: $destinationPath"
Write-Host "  DLL files:   $($copiedDlls.Count)"
 } |
    Select-Object -First 1
$tripletEntry = $cacheLines |
    Where-Object { $_ -match '^VCPKG_TARGET_TRIPLET:[^=]*=(.*)
# Stage DLLs from the existing Release configuration. This matches the
# Valhalla libraries already built in the user's shared build directory.
$runtimeDirectories = @(
    (Join-Path $buildRoot 'Release'),
    $vcpkgRuntime
) | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Container) } | Select-Object -Unique

if ($runtimeDirectories.Count -lt 2) {
    throw "Valhalla runtime DLL directories were not found under '$buildRoot'. Expected the Release and vcpkg runtime directories."
}

$destinationPath = [IO.Path]::GetFullPath($Destination)
New-Item -ItemType Directory -Path $destinationPath -Force | Out-Null

# Start with a clean staging directory so DLLs from an older Valhalla build
# cannot remain beside the newly staged helper.
Get-ChildItem -LiteralPath $destinationPath -Force | Remove-Item -Recurse -Force
Copy-Item -LiteralPath $helper -Destination (Join-Path $destinationPath 'valhalla_route_helper.exe') -Force

$copiedDlls = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
foreach ($directory in $runtimeDirectories) {
    foreach ($dll in Get-ChildItem -LiteralPath $directory -Filter '*.dll' -File) {
        $target = Join-Path $destinationPath $dll.Name
        if ($copiedDlls.Add($dll.Name)) {
            Copy-Item -LiteralPath $dll.FullName -Destination $target -Force
        }
        else {
            # A DLL already present beside the Release helper is the
            # selected runtime copy. The vcpkg directory is a fallback for
            # missing DLL names, not a second source from which to overwrite
            # or warn about expected duplicate names.
        }
    }
}

if (-not (Test-Path -LiteralPath (Join-Path $destinationPath 'valhalla_route_helper.exe') -PathType Leaf)) {
    throw 'Valhalla helper staging verification failed.'
}

Write-Host 'Valhalla helper runtime staged:'
Write-Host "  Build:       $buildRoot"
Write-Host "  Helper:      $((Get-Item (Join-Path $destinationPath 'valhalla_route_helper.exe')).Length) bytes"
Write-Host "  Destination: $destinationPath"
Write-Host "  DLL files:   $($copiedDlls.Count)"
 } |
    Select-Object -First 1

$hasInstalledDir = $null -ne $installedDirEntry
$hasTriplet = $null -ne $tripletEntry
if ($hasInstalledDir -xor $hasTriplet) {
    throw "CMake cache '$cmakeCache' contains only one of VCPKG_INSTALLED_DIR and VCPKG_TARGET_TRIPLET; refusing to stage DLLs from an unrelated vcpkg installation."
}

if ($hasInstalledDir -and $hasTriplet) {
    [void]($installedDirEntry -match '^VCPKG_INSTALLED_DIR:[^=]*=(.*)
# Stage DLLs from the existing Release configuration. This matches the
# Valhalla libraries already built in the user's shared build directory.
$runtimeDirectories = @(
    (Join-Path $buildRoot 'Release'),
    $vcpkgRuntime
) | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Container) } | Select-Object -Unique

if ($runtimeDirectories.Count -lt 2) {
    throw "Valhalla runtime DLL directories were not found under '$buildRoot'. Expected the Release and vcpkg runtime directories."
}

$destinationPath = [IO.Path]::GetFullPath($Destination)
New-Item -ItemType Directory -Path $destinationPath -Force | Out-Null

# Start with a clean staging directory so DLLs from an older Valhalla build
# cannot remain beside the newly staged helper.
Get-ChildItem -LiteralPath $destinationPath -Force | Remove-Item -Recurse -Force
Copy-Item -LiteralPath $helper -Destination (Join-Path $destinationPath 'valhalla_route_helper.exe') -Force

$copiedDlls = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
foreach ($directory in $runtimeDirectories) {
    foreach ($dll in Get-ChildItem -LiteralPath $directory -Filter '*.dll' -File) {
        $target = Join-Path $destinationPath $dll.Name
        if ($copiedDlls.Add($dll.Name)) {
            Copy-Item -LiteralPath $dll.FullName -Destination $target -Force
        }
        else {
            # A DLL already present beside the Release helper is the
            # selected runtime copy. The vcpkg directory is a fallback for
            # missing DLL names, not a second source from which to overwrite
            # or warn about expected duplicate names.
        }
    }
}

if (-not (Test-Path -LiteralPath (Join-Path $destinationPath 'valhalla_route_helper.exe') -PathType Leaf)) {
    throw 'Valhalla helper staging verification failed.'
}

Write-Host 'Valhalla helper runtime staged:'
Write-Host "  Build:       $buildRoot"
Write-Host "  Helper:      $((Get-Item (Join-Path $destinationPath 'valhalla_route_helper.exe')).Length) bytes"
Write-Host "  Destination: $destinationPath"
Write-Host "  DLL files:   $($copiedDlls.Count)"
)
    $vcpkgInstalledDir = $Matches[1].Trim()
    [void]($tripletEntry -match '^VCPKG_TARGET_TRIPLET:[^=]*=(.*)
# Stage DLLs from the existing Release configuration. This matches the
# Valhalla libraries already built in the user's shared build directory.
$runtimeDirectories = @(
    (Join-Path $buildRoot 'Release'),
    $vcpkgRuntime
) | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Container) } | Select-Object -Unique

if ($runtimeDirectories.Count -lt 2) {
    throw "Valhalla runtime DLL directories were not found under '$buildRoot'. Expected the Release and vcpkg runtime directories."
}

$destinationPath = [IO.Path]::GetFullPath($Destination)
New-Item -ItemType Directory -Path $destinationPath -Force | Out-Null

# Start with a clean staging directory so DLLs from an older Valhalla build
# cannot remain beside the newly staged helper.
Get-ChildItem -LiteralPath $destinationPath -Force | Remove-Item -Recurse -Force
Copy-Item -LiteralPath $helper -Destination (Join-Path $destinationPath 'valhalla_route_helper.exe') -Force

$copiedDlls = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
foreach ($directory in $runtimeDirectories) {
    foreach ($dll in Get-ChildItem -LiteralPath $directory -Filter '*.dll' -File) {
        $target = Join-Path $destinationPath $dll.Name
        if ($copiedDlls.Add($dll.Name)) {
            Copy-Item -LiteralPath $dll.FullName -Destination $target -Force
        }
        else {
            # A DLL already present beside the Release helper is the
            # selected runtime copy. The vcpkg directory is a fallback for
            # missing DLL names, not a second source from which to overwrite
            # or warn about expected duplicate names.
        }
    }
}

if (-not (Test-Path -LiteralPath (Join-Path $destinationPath 'valhalla_route_helper.exe') -PathType Leaf)) {
    throw 'Valhalla helper staging verification failed.'
}

Write-Host 'Valhalla helper runtime staged:'
Write-Host "  Build:       $buildRoot"
Write-Host "  Helper:      $((Get-Item (Join-Path $destinationPath 'valhalla_route_helper.exe')).Length) bytes"
Write-Host "  Destination: $destinationPath"
Write-Host "  DLL files:   $($copiedDlls.Count)"
)
    $vcpkgTriplet = $Matches[1].Trim()

    if ([string]::IsNullOrWhiteSpace($vcpkgInstalledDir) -or [string]::IsNullOrWhiteSpace($vcpkgTriplet)) {
        throw "CMake cache '$cmakeCache' has an empty vcpkg installation path or target triplet."
    }

    if (-not [IO.Path]::IsPathRooted($vcpkgInstalledDir)) {
        $vcpkgInstalledDir = Join-Path $buildRoot $vcpkgInstalledDir
    }
    $vcpkgRuntime = Join-Path (Join-Path $vcpkgInstalledDir $vcpkgTriplet) 'bin'
    if (-not (Test-Path -LiteralPath $vcpkgRuntime -PathType Container)) {
        throw "The vcpkg runtime directory recorded by CMake does not exist: $vcpkgRuntime"
    }
}
else {
    # Compatibility fallback for older CMake builds without vcpkg cache keys.
    $buildVcpkgRuntime = Join-Path $buildRoot 'vcpkg_installed\x64-windows-release\bin'
    $siblingVcpkgRuntime = Join-Path (Split-Path -Parent $buildRoot) 'vcpkg\installed\x64-windows-release\bin'
    $vcpkgRuntime = if (Test-Path -LiteralPath $buildVcpkgRuntime -PathType Container) {
        $buildVcpkgRuntime
    }
    elseif (Test-Path -LiteralPath $siblingVcpkgRuntime -PathType Container) {
        $siblingVcpkgRuntime
    }
    else {
        $null
    }
}

# Stage DLLs from the existing Release configuration. This matches the
# Valhalla libraries already built in the user's shared build directory.
$runtimeDirectories = @(
    (Join-Path $buildRoot 'Release'),
    $vcpkgRuntime
) | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Container) } | Select-Object -Unique

if ($runtimeDirectories.Count -lt 2) {
    throw "Valhalla runtime DLL directories were not found under '$buildRoot'. Expected the Release and vcpkg runtime directories."
}

$destinationPath = [IO.Path]::GetFullPath($Destination)
New-Item -ItemType Directory -Path $destinationPath -Force | Out-Null

# Start with a clean staging directory so DLLs from an older Valhalla build
# cannot remain beside the newly staged helper.
Get-ChildItem -LiteralPath $destinationPath -Force | Remove-Item -Recurse -Force
Copy-Item -LiteralPath $helper -Destination (Join-Path $destinationPath 'valhalla_route_helper.exe') -Force

$copiedDlls = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
foreach ($directory in $runtimeDirectories) {
    foreach ($dll in Get-ChildItem -LiteralPath $directory -Filter '*.dll' -File) {
        $target = Join-Path $destinationPath $dll.Name
        if ($copiedDlls.Add($dll.Name)) {
            Copy-Item -LiteralPath $dll.FullName -Destination $target -Force
        }
        else {
            # A DLL already present beside the Release helper is the
            # selected runtime copy. The vcpkg directory is a fallback for
            # missing DLL names, not a second source from which to overwrite
            # or warn about expected duplicate names.
        }
    }
}

if (-not (Test-Path -LiteralPath (Join-Path $destinationPath 'valhalla_route_helper.exe') -PathType Leaf)) {
    throw 'Valhalla helper staging verification failed.'
}

Write-Host 'Valhalla helper runtime staged:'
Write-Host "  Build:       $buildRoot"
Write-Host "  Helper:      $((Get-Item (Join-Path $destinationPath 'valhalla_route_helper.exe')).Length) bytes"
Write-Host "  Destination: $destinationPath"
Write-Host "  DLL files:   $($copiedDlls.Count)"
