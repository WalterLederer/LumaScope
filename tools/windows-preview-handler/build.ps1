#requires -Version 7.0
[CmdletBinding()]
param(
    [string]$BuildDirectory = (Join-Path $PSScriptRoot 'build'),
    [string]$Destination = (Join-Path $PSScriptRoot 'stage')
)

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'The Windows preview host must be built on Windows.' }

$source = $PSScriptRoot
$build = [IO.Path]::GetFullPath($BuildDirectory)
$destination = [IO.Path]::GetFullPath($Destination)
New-Item -ItemType Directory -Path $destination -Force | Out-Null

& cmake -S $source -B $build -A x64
if ($LASTEXITCODE -ne 0) { throw "Windows preview host CMake configuration failed ($LASTEXITCODE)." }

& cmake --build $build --config Release --parallel 8
if ($LASTEXITCODE -ne 0) { throw "Windows preview host build failed ($LASTEXITCODE)." }

$executable = Join-Path $destination 'lumascope_windows_preview_handler.exe'
if (-not (Test-Path -LiteralPath $executable -PathType Leaf)) {
    throw "Windows preview host was not created: $executable"
}
Write-Host "Windows preview host ready: $executable"
