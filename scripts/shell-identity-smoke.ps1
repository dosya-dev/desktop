# CI end-to-end check of dosya's sparse identity package and Windows 11 menu
# handler, with a throwaway self-signed certificate (subject = the manifest's
# Publisher) standing in for the YubiKey one. Needs admin (the CI runner).
#
#   pwsh scripts/shell-identity-smoke.ps1 -Out <dir with dosya-shell.dll, dosya-shell-identity.msix,
#     stub-dosya.exe, shell-client.exe and dosya-cloud-files.node>
param([Parameter(Mandatory)] [string] $Out)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$native = Join-Path $here '..\native\windows\DosyaShell'
[xml]$manifest = Get-Content (Join-Path $native 'package\AppxManifest.xml')
$publisher = $manifest.Package.Identity.Publisher
$name = $manifest.Package.Identity.Name
Write-Host "[identity] $name by $publisher"

# A fake install folder laid out like the real one: dosya.exe + resources\dosya-shell.dll.
$install = Join-Path $env:RUNNER_TEMP 'dosya-install'
New-Item -ItemType Directory -Force (Join-Path $install 'resources') | Out-Null
Copy-Item (Join-Path $Out 'dosya-shell.dll') (Join-Path $install 'resources\dosya-shell.dll')
Copy-Item (Join-Path $Out 'stub-dosya.exe') (Join-Path $install 'dosya.exe')

# Throwaway code-signing certificate, trusted for this run only.
$cert = New-SelfSignedCertificate -Type CodeSigningCert -Subject $publisher -CertStoreLocation Cert:\CurrentUser\My `
  -KeyUsage DigitalSignature -TextExtension @('2.5.29.37={text}1.3.6.1.5.5.7.3.3', '2.5.29.19={text}')
$pfx = Join-Path $env:RUNNER_TEMP 'test.pfx'
$pw = ConvertTo-SecureString -String 'dosya-ci' -Force -AsPlainText
Export-PfxCertificate -Cert $cert -FilePath $pfx -Password $pw | Out-Null
Import-PfxCertificate -FilePath $pfx -CertStoreLocation Cert:\LocalMachine\TrustedPeople -Password $pw | Out-Null
Import-PfxCertificate -FilePath $pfx -CertStoreLocation Cert:\LocalMachine\Root -Password $pw | Out-Null

# Sign a copy: the unsigned original is what gets uploaded for the real signing.
$msix = Join-Path $env:RUNNER_TEMP 'dosya-shell-identity.test.msix'
Copy-Item (Join-Path $Out 'dosya-shell-identity.msix') $msix
$signtool = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\signtool.exe" | Sort-Object FullName | Select-Object -Last 1
& $signtool.FullName sign /fd SHA256 /f $pfx /p dosya-ci $msix
if ($LASTEXITCODE -ne 0) { throw 'signtool failed' }

try {
  Add-AppxPackage -Path $msix -ExternalLocation $install
  $pkg = Get-AppxPackage -Name $name
  if (-not $pkg) { throw 'package not registered' }
  Write-Host "[identity] registered $($pkg.PackageFullName)"

  # Spaces, an apostrophe and brackets: the quoting has to survive all of them.
  $file = Join-Path $env:RUNNER_TEMP "Ana's report (q1).txt"
  Set-Content -LiteralPath $file -Value 'hello'
  $argsFile = Join-Path $env:TEMP 'dosya-shell-test-args.txt'
  Remove-Item -LiteralPath $argsFile -ErrorAction SilentlyContinue

  $client = Join-Path $Out 'shell-client.exe'
  $output = & $client upload $file
  Write-Host ($output -join "`n")
  if ($LASTEXITCODE -ne 0) { throw "shell-client exited $LASTEXITCODE" }
  if (-not ($output -match '^title=Upload to dosya$')) { throw 'wrong title' }
  if (-not ($output -match '^state=0$')) { throw 'command not enabled' }

  for ($i = 0; $i -lt 50 -and -not (Test-Path $argsFile); $i++) { Start-Sleep -Milliseconds 200 }
  if (-not (Test-Path $argsFile)) { throw 'the menu command did not start dosya.exe' }
  $launched = Get-Content -Raw $argsFile
  Write-Host "[identity] launched: $launched"
  $expected = '--dosya-upload "' + $file + '"'
  if (-not $launched.Contains($expected)) { throw "unexpected command line, wanted $expected" }

  Remove-Item -LiteralPath $argsFile
  $output = & $client sync $env:RUNNER_TEMP
  if ($LASTEXITCODE -ne 0) { throw "sync command exited $LASTEXITCODE" }
  for ($i = 0; $i -lt 50 -and -not (Test-Path $argsFile); $i++) { Start-Sleep -Milliseconds 200 }
  if (-not (Get-Content -Raw $argsFile).Contains('--dosya-sync')) { throw 'sync command did not start dosya.exe --dosya-sync' }

  # Share / Copy link only inside a dosya folder (Roots); Upload / Sync only outside.
  $dosyaRoot = Join-Path $env:RUNNER_TEMP 'dosya root'
  $inside = Join-Path $dosyaRoot 'Q1 report.pdf'
  New-Item -ItemType Directory -Force $dosyaRoot | Out-Null
  Set-Content -LiteralPath $inside -Value 'pdf'
  New-Item -Force 'HKCU:\Software\dosya\Shell' | Out-Null
  New-ItemProperty -Force -Path 'HKCU:\Software\dosya\Shell' -Name Roots -PropertyType MultiString -Value @($dosyaRoot) | Out-Null
  function State($kind, $path) {
    $o = & $client $kind $path noinvoke
    ($o | Where-Object { $_ -like 'state=*' }) -replace 'state=', ''
  }
  # ECS_ENABLED = 0, ECS_HIDDEN = 2
  $expect = @(
    @('share', $inside, '0'), @('copylink', $inside, '0'), @('upload', $inside, '2'), @('sync', $dosyaRoot, '2'),
    @('share', $file, '2'), @('copylink', $file, '2'), @('upload', $file, '0')
  )
  foreach ($e in $expect) {
    $got = State $e[0] $e[1]
    if ($got -ne $e[2]) { throw "$($e[0]) on $($e[1]): state $got, wanted $($e[2])" }
  }
  Write-Host '[identity] visibility OK'

  foreach ($kind in @(@('share', '--dosya-share'), @('copylink', '--dosya-copy-link'))) {
    Remove-Item -LiteralPath $argsFile -ErrorAction SilentlyContinue
    & $client $kind[0] $inside | Out-Null
    for ($i = 0; $i -lt 50 -and -not (Test-Path $argsFile); $i++) { Start-Sleep -Milliseconds 200 }
    if (-not (Test-Path $argsFile)) { throw "$($kind[0]) did not start dosya.exe" }
    $want = $kind[1] + ' "' + $inside + '"'
    if (-not (Get-Content -Raw $argsFile).Contains($want)) { throw "$($kind[0]) launched '$(Get-Content -Raw $argsFile)', wanted $want" }
  }
  Write-Host '[identity] share + copy link OK'

  # The Store build starts dosya through its package; the same path, forced here.
  New-ItemProperty -Force -Path 'HKCU:\Software\dosya\Shell' -Name LaunchMode -Value 'activate' | Out-Null
  Remove-Item -LiteralPath $argsFile -ErrorAction SilentlyContinue
  $o = & $client copylink $inside
  Write-Host ($o -join "`n")
  for ($i = 0; $i -lt 50 -and -not (Test-Path $argsFile); $i++) { Start-Sleep -Milliseconds 200 }
  if (-not (Test-Path $argsFile) -or -not (Get-Content -Raw $argsFile).Contains('--dosya-copy-link')) { throw 'package activation did not start dosya.exe --dosya-copy-link' }
  Write-Host "[identity] activation launched: $(Get-Content -Raw $argsFile)"
  Remove-ItemProperty -Path 'HKCU:\Software\dosya\Shell' -Name LaunchMode

  # Drive thumbnails. The app registers the drive from a copy of itself started
  # through the package (--dosya-register-drive); probe-register.exe plays that
  # dosya.exe here, so the package is registered again over a second folder.
  Get-AppxPackage -Name $name | Remove-AppxPackage
  $install2 = Join-Path $env:RUNNER_TEMP 'dosya-install-2'
  New-Item -ItemType Directory -Force (Join-Path $install2 'resources') | Out-Null
  Copy-Item (Join-Path $Out 'dosya-shell.dll') (Join-Path $install2 'resources\dosya-shell.dll')
  Copy-Item (Join-Path $Out 'probe-register.exe') (Join-Path $install2 'dosya.exe')
  Add-AppxPackage -Path $msix -ExternalLocation $install2
  $aumid = (Get-AppxPackage -Name $name).PackageFamilyName + '!dosya'
  Write-Host "[identity] AUMID $aumid"
  New-ItemProperty -Force -Path 'HKCU:\Software\dosya\Shell' -Name Debug -PropertyType DWord -Value 1 | Out-Null
  $log = Join-Path $env:USERPROFILE 'AppData\LocalLow\dosya-shell.log'
  Remove-Item -LiteralPath $log -ErrorAction SilentlyContinue
  node (Join-Path $here 'drive-thumbs-smoke.mjs') (Join-Path $Out 'dosya-cloud-files.node') $client $aumid
  $thumbsFailed = $LASTEXITCODE -ne 0
  if (Test-Path $log) { Get-Content $log | ForEach-Object { Write-Host "[thumbs-log] $_" } } else { Write-Host '[thumbs-log] (no log)' }
  Remove-ItemProperty -Path 'HKCU:\Software\dosya\Shell' -Name Debug
  if ($thumbsFailed) { throw 'drive thumbnails failed' }
  Write-Host '[identity] OK'
} finally {
  Get-AppxPackage -Name $name | Remove-AppxPackage
}

