#requires -Version 7.0
[CmdletBinding()]
param(
    [string]$BuildDirectory = (Join-Path $PSScriptRoot 'build'),
    [string]$Destination = (Join-Path $PSScriptRoot 'stage')
)

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'The DXGI loupe helper must be built on Windows.' }

$source = $PSScriptRoot
$build = [IO.Path]::GetFullPath($BuildDirectory)
$destination = [IO.Path]::GetFullPath($Destination)
$cache = Join-Path $build 'CMakeCache.txt'

# Reuse the already configured prototype build (including its existing vcpkg
# toolchain). Only a fresh build directory needs VCPKG_ROOT for configuration.
if (-not (Test-Path -LiteralPath $cache -PathType Leaf)) {
    $vcpkgRoot = $env:VCPKG_ROOT
    if ([string]::IsNullOrWhiteSpace($vcpkgRoot)) {
        throw "No existing CMake configuration was found at '$build'. Configure the prototype once with your existing vcpkg toolchain, or set VCPKG_ROOT."
    }
    $toolchain = Join-Path $vcpkgRoot 'scripts/buildsystems/vcpkg.cmake'
    if (-not (Test-Path -LiteralPath $toolchain -PathType Leaf)) {
        throw "The vcpkg CMake toolchain was not found: $toolchain"
    }

    & cmake -S $source -B $build -A x64 "-DCMAKE_TOOLCHAIN_FILE=$toolchain"
    if ($LASTEXITCODE -ne 0) { throw "DXGI loupe CMake configuration failed ($LASTEXITCODE)." }
}

& cmake --build $build --target lumascope-dxgi-loupe --config Release --parallel 8
if ($LASTEXITCODE -ne 0) { throw "DXGI loupe helper build failed ($LASTEXITCODE)." }

$builtExecutable = Join-Path $build 'Release/lumascope-dxgi-loupe.exe'
if (-not (Test-Path -LiteralPath $builtExecutable -PathType Leaf)) {
    throw "DXGI loupe helper was not created: $builtExecutable"
}
New-Item -ItemType Directory -Path $destination -Force | Out-Null
$stagedExecutable = Join-Path $destination 'lumascope_dxgi_loupe.exe'
Copy-Item -LiteralPath $builtExecutable -Destination $stagedExecutable -Force
Write-Host "DXGI loupe helper ready: $stagedExecutable"
