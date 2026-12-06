$ErrorActionPreference = "Stop"
. "$PSScriptRoot\install-windows.ps1"

function Assert($Condition, $Message) {
    if (-not $Condition) { throw $Message }
}

$tmp = Join-Path ([IO.Path]::GetTempPath()) "herdr-install-test-$([guid]::NewGuid().ToString('N'))"
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
    $binary = Join-Path $tmp "build.exe"
    $icon = Join-Path $tmp "icon.svg"
    $browser = Join-Path $tmp "browser-helper"
    $destination = Join-Path $tmp "Programs\kavex"
    Set-Content -LiteralPath $binary -Value "first build"
    Set-Content -LiteralPath $icon -Value "icon"
    New-Item -ItemType Directory -Path $browser | Out-Null
    Set-Content -LiteralPath "$browser\main.mjs" -Value "first helper"
    Set-Content -LiteralPath "$browser\old-file" -Value "obsolete"
    Install-KavexAppFiles $binary $icon $destination $browser
    Assert ((Get-Content "$destination\kavex.exe") -eq "first build") "First install lost the binary"
    Assert ((Get-Content "$destination\kavex.svg") -eq "icon") "First install lost the icon"
    Assert ((Get-Content "$destination\browser-helper\main.mjs") -eq "first helper") "First install lost the helper"

    Set-Content -LiteralPath $binary -Value "new build"
    Set-Content -LiteralPath "$browser\main.mjs" -Value "new helper"
    Remove-Item -LiteralPath "$browser\old-file"
    Install-KavexAppFiles $binary $icon $destination $browser
    Assert ((Get-Content "$destination\kavex.exe") -eq "new build") "Replacement kept the old binary"
    Assert ((Get-Content "$destination\browser-helper\main.mjs") -eq "new helper") "Replacement kept the old helper"
    Assert (-not (Test-Path -LiteralPath "$destination\browser-helper\old-file")) "Replacement kept obsolete helper files"
    Assert ((Get-ChildItem (Split-Path $destination)).Count -eq 1) "Replacement left temporary files"

    # Native-only install (no bundled browser-helper) drops the old helper cleanly.
    Set-Content -LiteralPath $binary -Value "native build"
    Install-KavexAppFiles $binary $icon $destination
    Assert ((Get-Content "$destination\kavex.exe") -eq "native build") "Native replacement lost the binary"
    Assert (-not (Test-Path -LiteralPath "$destination\browser-helper")) "Native replacement kept obsolete browser-helper"
    Set-Content -LiteralPath $binary -Value "new build"
    Install-KavexAppFiles $binary $icon $destination $browser

    # Fail the promotion, then the rollback too, using real moves otherwise.
    function Rename-Item {
        param($LiteralPath, $NewName)
        $script:moves++
        if ($script:failMoves -contains $script:moves) { throw "injected move failure $script:moves" }
        Microsoft.PowerShell.Management\Rename-Item -LiteralPath $LiteralPath -NewName $NewName
    }
    foreach ($failures in @(@(2), @(2, 3))) {
        $script:moves = 0
        $script:failMoves = $failures
        $errorText = $null
        try { Install-KavexAppFiles $binary $icon $destination $browser }
        catch { $errorText = $_.ToString() }
        Assert ($null -ne $errorText) "Failed installation reported success"
        if ($failures.Count -eq 1) {
            Assert ((Get-Content "$destination\kavex.exe") -eq "new build") "Rollback lost the previous build"
            Assert ((Get-Content "$destination\browser-helper\main.mjs") -eq "new helper") "Rollback lost the previous helper"
        } else {
            $backup = Get-ChildItem (Split-Path $destination) -Directory -Filter "kavex.old-*"
            Assert ($backup.Count -eq 1) "Failed rollback lost the backup"
            Assert ($errorText.Contains($backup.FullName)) "Failed rollback did not report the backup path"
            Assert ((Get-Content "$($backup.FullName)\kavex.exe") -eq "new build") "Failed rollback damaged the backup"
        }
        Assert (-not (Get-ChildItem (Split-Path $destination) -Directory -Filter "kavex.install-*")) "Failed install left staging files"
    }
    Write-Host "Installer file replacement and rollback checks passed."
} finally {
    Remove-Item Function:Rename-Item -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $tmp -Recurse -Force
}
