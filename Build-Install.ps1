param([string]$SdkDir = '', [string]$HanaHome = (Join-Path $env:USERPROFILE '.hanako'))
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$manifest = Get-Content -LiteralPath (Join-Path $root 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$version = $manifest.version
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('HanakoSync-build-' + [guid]::NewGuid().ToString('N'))
$stage = Join-Path $tmp 'app'
$zip = Join-Path $root "HanakoSync-v$version-install.zip"
try {
  New-Item -ItemType Directory -Path $stage -Force | Out-Null
  # Prefer the current server SDK. No user settings or credentials are read.
  if (-not $SdkDir) {
    $servers = Join-Path $HanaHome 'artifacts\server'
    $candidate = Get-ChildItem -LiteralPath $servers -Directory -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -like '1.6.60-beta-*' } | Sort-Object LastWriteTime -Descending |
      ForEach-Object { Join-Path $_.FullName 'skills2set\hana-app-creator\assets\sdk\hana-app-sdk.tgz' } |
      Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    if ($candidate) {
      $unpack = Join-Path $tmp 'sdk-unpack'
      New-Item -ItemType Directory -Path $unpack | Out-Null
      & tar.exe -xzf $candidate -C $unpack
      if ($LASTEXITCODE -ne 0) { throw 'Official SDK extraction failed.' }
      $SdkDir = Join-Path $unpack 'package\dist'
    } else {
      $SdkDir = Join-Path $HanaHome 'apps\github-actions-manager\sdk'
    }
  }
  $uiSdk = Join-Path $SdkDir 'ui.js'
  $serverSdk = Join-Path $SdkDir 'app-contract\server-client.js'
  if (!(Test-Path -LiteralPath $uiSdk -PathType Leaf) -or !(Test-Path -LiteralPath $serverSdk -PathType Leaf)) {
    throw 'Official SDK not found. Supply -SdkDir with the installed SDK dist directory (ui.js and app-contract/server-client.js).'
  }
  Write-Host "Using official SDK: $SdkDir"
  foreach ($name in @('manifest.json','package.json','index.js','lib','assets','ui')) {
    Copy-Item -LiteralPath (Join-Path $root $name) -Destination $stage -Recurse
  }
  Copy-Item -LiteralPath $SdkDir -Destination (Join-Path $stage 'sdk') -Recurse
  $uiAssets = Join-Path $stage 'ui\assets'
  New-Item -ItemType Directory -Path $uiAssets -Force | Out-Null
  Copy-Item -LiteralPath $uiSdk -Destination (Join-Path $uiAssets 'sdk.js')
  # Match the working GithubActionsManager package layout and check every declared asset.
  $required = @('manifest.json','index.js','package.json','lib/core.js','lib/github.js','ui/sync.js','ui/bridge.js','ui/assets/sdk.js','sdk/app-contract/server-client.js',$manifest.icon)
  foreach ($card in $manifest.contributes.cards) {
    $required += @(('ui/' + $card.route.TrimStart('/')), ('ui/' + $card.face.image), ('ui/' + $card.pageIcon))
  }
  foreach ($name in $required) {
    $file = Join-Path $stage $name
    if (!(Test-Path -LiteralPath $file -PathType Leaf) -or (Get-Item -LiteralPath $file).Length -eq 0) { throw "Missing or empty package file: $name" }
  }
  $tempZip = Join-Path $tmp 'install.zip'
  Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $tempZip -CompressionLevel Optimal
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $archive = [IO.Compression.ZipFile]::OpenRead($tempZip)
  try {
    foreach ($name in $required) {
      $entry = $archive.Entries | Where-Object { $_.FullName.Replace('\','/') -eq $name } | Select-Object -First 1
      if (!$entry -or $entry.Length -eq 0) { throw "ZIP validation failed: $name" }
    }
  } finally { $archive.Dispose() }
  Copy-Item -LiteralPath $tempZip -Destination $zip -Force
  Write-Host "`nINSTALL ZIP: $zip" -ForegroundColor Green
  Write-Host 'Open HanaAgent > Market > Local install and select this generated ZIP.'
} finally { if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Recurse -Force } }
