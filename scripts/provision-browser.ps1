# Windows bootstrap uses stock curl.exe and tar.exe, no npm or Node on PATH.
param([Parameter(Mandatory)][string]$Destination)
$ErrorActionPreference = "Stop"
if ($env:OS -ne "Windows_NT") { throw "This browser bootstrap requires Windows." }
$cpu = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
# Playwright supplies an x64 shell. x64 Node and Chromium run together under
# emulation on Windows 11 Arm, including beside a native source-built Kavex.
if ($cpu -notin @('AMD64', 'ARM64')) { throw "The Kavex browser runtime requires x64 Windows or Windows 11 Arm." }
$root = Split-Path -Parent $PSScriptRoot
$line = Get-Content -LiteralPath "$root\distribution\browser-node.tsv" | Where-Object { $_ -match '^windows-x86_64 ' }
$target, $archive, $want = $line -split '\s+'
$version = ($archive -split '-')[1]
$temp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$work = Join-Path $temp "kavex-browser-$([guid]::NewGuid().ToString('N'))"
New-Item -ItemType Directory -Path $work | Out-Null
try {
    $download = Join-Path $work $archive
    & "$env:SystemRoot\System32\curl.exe" -fsSL --retry 3 "https://nodejs.org/dist/$version/$archive" -o $download
    if ($LASTEXITCODE -ne 0) { throw "Could not download the pinned Node runtime." }
    if ((Get-FileHash -LiteralPath $download -Algorithm SHA256).Hash -ne $want) { throw "Node checksum mismatch ($archive)." }
    & "$env:SystemRoot\System32\tar.exe" -xf $download -C $work
    if ($LASTEXITCODE -ne 0) { throw "Could not extract the pinned Node runtime." }
    $nodeHome = Join-Path $work ([IO.Path]::GetFileNameWithoutExtension($archive))
    & "$nodeHome\node.exe" "$root\scripts\stage-browser.mjs" stage $Destination $target $nodeHome
    if ($LASTEXITCODE -ne 0) { throw "Could not stage the browser runtime." }
} finally {
    if ((Split-Path $work -Parent).TrimEnd('\') -eq $temp.TrimEnd('\')) {
        Remove-Item -LiteralPath $work -Recurse -Force
    }
}
