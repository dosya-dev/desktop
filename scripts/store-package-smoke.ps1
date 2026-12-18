# CI check of the Microsoft Store package's File Explorer commands and Share
# target: the real manifest (build/appx-manifest.xml + build/appx-extensions.xml)
# is packed with makeappx (schema validation), signed with a throwaway
# certificate for the Store publisher, installed, and its COM commands are
# driven the way File Explorer does. A stub stands in for dosya.exe.
#
#   pwsh scripts/store-package-smoke.ps1 -Out <dir with dosya-shell.dll, stub-dosya.exe, shell-client.exe>
param([Parameter(Mandatory)] [string] $Out)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$desktop = Join-Path $here '..'
$layout = Join-Path $env:RUNNER_TEMP 'store-layout'
Remove-Item -Recurse -Force $layout -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force (Join-Path $layout 'app\resources'), (Join-Path $layout 'assets') | Out-Null
Copy-Item (Join-Path $Out 'stub-dosya.exe') (Join-Path $layout 'app\dosya.exe')
Copy-Item (Join-Path $Out 'dosya-shell.dll') (Join-Path $layout 'app\resources\dosya-shell.dll')
Copy-Item (Join-Path $desktop 'build\appx\*.png') (Join-Path $layout 'assets')
node (Join-Path $here 'store-manifest.mjs') (Join-Path $layout 'AppxManifest.xml')
if ($LASTEXITCODE -ne 0) { throw 'manifest generation failed' }
[xml]$m = Get-Content (Join-Path $layout 'AppxManifest.xml')
$publisher = $m.Package.Identity.Publisher
$name = $m.Package.Identity.Name

$makeappx = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\makeappx.exe" | Sort-Object FullName | Select-Object -Last 1
$signtool = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\signtool.exe" | Sort-Object FullName | Select-Object -Last 1
$pkg = Join-Path $env:RUNNER_TEMP 'store-test.msix'
& $makeappx.FullName pack /o /d $layout /p $pkg
if ($LASTEXITCODE -ne 0) { throw 'makeappx rejected the Store manifest' }

$cert = New-SelfSignedCertificate -Type CodeSigningCert -Subject $publisher -CertStoreLocation Cert:\CurrentUser\My `
  -KeyUsage DigitalSignature -TextExtension @('2.5.29.37={text}1.3.6.1.5.5.7.3.3', '2.5.29.19={text}')
$pfx = Join-Path $env:RUNNER_TEMP 'store-test.pfx'
$pw = ConvertTo-SecureString -String 'dosya-ci' -Force -AsPlainText
Export-PfxCertificate -Cert $cert -FilePath $pfx -Password $pw | Out-Null
Import-PfxCertificate -FilePath $pfx -CertStoreLocation Cert:\LocalMachine\TrustedPeople -Password $pw | Out-Null
Import-PfxCertificate -FilePath $pfx -CertStoreLocation Cert:\LocalMachine\Root -Password $pw | Out-Null
& $signtool.FullName sign /fd SHA256 /f $pfx /p dosya-ci $pkg
if ($LASTEXITCODE -ne 0) { throw 'signtool failed' }

try {
  Add-AppxPackage -Path $pkg
  $installed = Get-AppxPackage -Name $name
  if (-not $installed) { throw 'Store package not registered' }
  Write-Host "[store] installed $($installed.PackageFullName) at $($installed.InstallLocation)"

  $client = Join-Path $Out 'shell-client.exe'
  $file = Join-Path $env:RUNNER_TEMP 'store test.txt'
  Set-Content -LiteralPath $file -Value 'hi'
  New-Item -Force 'HKCU:\Software\dosya\Shell' | Out-Null
  New-ItemProperty -Force -Path 'HKCU:\Software\dosya\Shell' -Name Roots -PropertyType MultiString -Value @() | Out-Null
  Remove-ItemProperty -Path 'HKCU:\Software\dosya\Shell' -Name LaunchMode -ErrorAction SilentlyContinue
  $argsFile = Join-Path $env:TEMP 'dosya-shell-test-args.txt'
  Remove-Item -LiteralPath $argsFile -ErrorAction SilentlyContinue

  # The exe is under WindowsApps, so the DLL starts dosya through the package.
  $o = & $client upload $file
  Write-Host ($o -join "`n")
  if (-not ($o -match '^title=Upload to dosya$')) { throw 'Store package: no Upload command' }
  # Inside the package, AppData writes land in the package's LocalCache.
  $redirected = Join-Path $env:LOCALAPPDATA "Packages\$($installed.PackageFamilyName)\LocalCache\Local\Temp\dosya-shell-test-args.txt"
  for ($i = 0; $i -lt 75 -and -not (Test-Path $argsFile) -and -not (Test-Path $redirected); $i++) { Start-Sleep -Milliseconds 200 }
  if (Test-Path $redirected) { $argsFile = $redirected }
  if (-not (Test-Path $argsFile)) { throw 'Store package: the command did not start dosya' }
  $launched = Get-Content -Raw $argsFile
  Write-Host "[store] launched: $launched"
  if (-not $launched.Contains('--dosya-upload "' + $file + '"')) { throw "Store package: unexpected command line $launched" }
  Write-Host '[store] OK'
} finally {
  Get-AppxPackage -Name $name | Remove-AppxPackage
}
