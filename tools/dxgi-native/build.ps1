#requires -Version 7.0
[CmdletBinding()]
param(
    [string]$BuildDirectory = (Join-Path $PSScriptRoot 'build'),
    [string]$Destination = (Join-Path $PSScriptRoot 'stage')
)

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') {
    throw 'The native DXGI addon must be built on Windows.'
}

$source = $PSScriptRoot
$build = [IO.Path]::GetFullPath($BuildDirectory)
$destination = [IO.Path]::GetFullPath($Destination)

& cmake -S $source -B $build -A x64
if ($LASTEXITCODE -ne 0) {
    throw "DXGI Node-API CMake configuration failed ($LASTEXITCODE)."
}

& cmake --build $build --config Release --parallel 8
if ($LASTEXITCODE -ne 0) {
    throw "DXGI Node-API addon build failed ($LASTEXITCODE)."
}

$builtAddon = Join-Path $build 'Release/lumascope_dxgi.node'
if (-not (Test-Path -LiteralPath $builtAddon -PathType Leaf)) {
    throw "CMake completed but the native addon was not created: $builtAddon"
}

New-Item -ItemType Directory -Path $destination -Force | Out-Null
$stagedAddon = Join-Path $destination 'lumascope_dxgi.node'
Copy-Item -LiteralPath $builtAddon -Destination $stagedAddon -Force
Write-Host "DXGI Node-API addon ready: $stagedAddon"
