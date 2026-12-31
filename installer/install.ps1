# tenet-installer: installs or removes tenet on Windows, without admin rights.
#   irm https://github.com/MacLeodTech/tenet/releases/latest/download/install.ps1 | iex
#   .\install.ps1 -Uninstall
param([switch]$Uninstall)

# Everything runs inside a function, so that a download cut short runs nothing, and failing never closes the window.
function Invoke-TenetInstaller([bool]$Remove) {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $nodeVersion = '@NODE_VERSION@'
  $from = if ($env:TENET_INSTALL_FROM) { $env:TENET_INSTALL_FROM } else { 'https://github.com/MacLeodTech/tenet/releases/latest/download' }
  $custom = [bool]$env:TENET_INSTALL_ROOT
  $root = if ($custom) { $env:TENET_INSTALL_ROOT } else { Join-Path $env:LOCALAPPDATA 'tenet' }
  $env:TENET_INSTALL_ROOT = $root
  $bin = Join-Path $root 'bin'
  $tar = Join-Path $env:SystemRoot 'System32\tar.exe'

  # A download address or, for testing, a folder.
  function Get-File($source, $to) {
    if ($source -match '^https://') { Invoke-WebRequest -UseBasicParsing -Uri $source -OutFile $to }
    else { Copy-Item -LiteralPath $source -Destination $to }
  }
  # 24 or later, but not 26.0.0 to 26.15.0 (the same rule as supportedNode in doctor.mjs).
  function Test-Node($path) {
    try { $v = [version](& $path -p 'process.versions.node') } catch { return $false }
    if ($v.Major -eq 26) { return $v -ge [version]'26.15.1' }
    return $v.Major -ge 24
  }
  # Not Get-FileHash: Windows PowerShell started from PowerShell 7 inherits its module path and cannot find it.
  function Get-Sha256($file) {
    $stream = [IO.File]::OpenRead($file)
    try { [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($stream)) -replace '-', '' }
    finally { $stream.Dispose() }
  }
  # The Node to use, if one is already here: the one on PATH, the private copy, else the one tenet was installed with.
  function Find-Node {
    $found = Get-Command node -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($found -and (Test-Node $found.Source)) { return $found.Source }
    $private = Get-ChildItem -Path (Join-Path $root 'node\node-v*\node.exe') -ErrorAction SilentlyContinue |
      Where-Object { Test-Node $_.FullName } | Select-Object -First 1 -ExpandProperty FullName
    if ($private) { return $private }
    $record = Join-Path $root 'node-path'
    if (Test-Path -LiteralPath $record) {
      $recorded = (Get-Content -LiteralPath $record -Raw -Encoding UTF8).Trim()
      if ((Test-Path -LiteralPath $recorded) -and (Test-Node $recorded)) { return $recorded }
    }
  }
  # The user's PATH, read and written unexpanded so that entries such as %USERPROFILE%\bin stay as they are.
  function Set-UserPath([bool]$Present) {
    $key = Get-Item 'HKCU:\Environment'
    $path = $key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
    $entries = @($path -split ';' | Where-Object { $_ -and $_ -ne $bin })
    if ($Present) { $entries += $bin }
    Set-ItemProperty -Path 'HKCU:\Environment' -Name Path -Value ($entries -join ';') -Type ExpandString
    # Setting and clearing any variable this way tells running programs that the environment changed.
    [Environment]::SetEnvironmentVariable('TENET_PATH_CHANGED', '1', 'User')
    [Environment]::SetEnvironmentVariable('TENET_PATH_CHANGED', $null, 'User')
  }

  if ($Remove) {
    $currentFile = Join-Path $root 'current'
    if (-not (Test-Path -LiteralPath $currentFile)) { throw "tenet is not installed in $root" }
    $current = (Get-Content -LiteralPath $currentFile -Raw).Trim()
    $node = Find-Node
    if (-not $node) { throw 'Node 24 or later is needed to uninstall' }
    & $node (Join-Path $root "versions\$current\installer\install.mjs") --uninstall
    if ($LASTEXITCODE -ne 0) { throw 'uninstall failed' }
    # A private Node cannot delete itself while it runs, so it goes here.
    Get-ChildItem -Path (Join-Path $root 'node\node-v*') -ErrorAction SilentlyContinue |
      Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName '.tenet-installer') } | Remove-Item -Recurse -Force
    foreach ($dir in (Join-Path $root 'node'), $bin, $root) {
      if ((Test-Path -LiteralPath $dir) -and -not (Get-ChildItem -LiteralPath $dir -Force)) { Remove-Item -LiteralPath $dir }
    }
    if (-not $custom) { Set-UserPath $false }
    return
  }

  $tmp = Join-Path ([IO.Path]::GetTempPath()) ([IO.Path]::GetRandomFileName())
  New-Item -ItemType Directory -Path $tmp | Out-Null
  try {
    $package = Join-Path $tmp 'tenet.tar.gz'
    Get-File "$from/tenet.tar.gz" $package
    Get-File "$from/tenet.tar.gz.sha256" "$package.sha256"
    $want = ((Get-Content -LiteralPath "$package.sha256" -Raw) -split '\s+')[0]
    if ((Get-Sha256 $package) -ne $want) {
      throw 'the download does not match its checksum: nothing was changed'
    }

    $fetched = $null
    $node = Find-Node
    if (-not $node) {
      $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
      $want = if ($arch -eq 'arm64') { '@NODE_SHA_WIN_ARM64@' } else { '@NODE_SHA_WIN_X64@' }
      $name = "node-v$nodeVersion-win-$arch"
      $base = if ($env:TENET_NODE_FROM) { $env:TENET_NODE_FROM } else { 'https://nodejs.org/dist' }
      Write-Host "Fetching Node $nodeVersion for tenet's own use..."
      $zip = Join-Path $tmp 'node.zip'
      Get-File "$base/v$nodeVersion/$name.zip" $zip
      if ((Get-Sha256 $zip) -ne $want) { throw 'the Node download does not match its checksum' }
      Push-Location -LiteralPath $tmp
      try { & $tar -xf 'node.zip' } finally { Pop-Location }
      if ($LASTEXITCODE -ne 0) { throw 'could not unpack Node' }
      $nodes = Join-Path $root 'node'
      New-Item -ItemType Directory -Force -Path $nodes | Out-Null
      $target = Join-Path $nodes $name
      if (Test-Path -LiteralPath $target) {
        if (-not (Test-Path -LiteralPath (Join-Path $target '.tenet-installer'))) { throw "$target exists and was not put there by this installer" }
        Remove-Item -LiteralPath $target -Recurse -Force
      }
      # Uninstall removes only folders with this mark.
      New-Item -ItemType File -Path (Join-Path (Join-Path $tmp $name) '.tenet-installer') | Out-Null
      Move-Item -LiteralPath (Join-Path $tmp $name) -Destination $target
      $node = Join-Path $target 'node.exe'
      $fetched = $target
    }

    Push-Location -LiteralPath $tmp
    try { & $tar -xzf 'tenet.tar.gz' } finally { Pop-Location }
    if ($LASTEXITCODE -ne 0) { throw 'could not unpack tenet' }
    $installer = (Get-ChildItem -Path (Join-Path $tmp 'tenet-*\installer\install.mjs') | Select-Object -First 1).FullName
    $env:TENET_NODE = $node
    & $node $installer
    if ($LASTEXITCODE -ne 0) {
      # Nothing was installed, so a Node fetched for it goes too: uninstall could not find it.
      if ($fetched) {
        Remove-Item -LiteralPath $fetched -Recurse -Force -ErrorAction SilentlyContinue
        foreach ($dir in (Join-Path $root 'node'), (Join-Path $root 'versions'), $root) {
          if ((Test-Path -LiteralPath $dir) -and -not (Get-ChildItem -LiteralPath $dir -Force)) { Remove-Item -LiteralPath $dir }
        }
      }
      throw 'install failed'
    }
    if (-not $custom) {
      Set-UserPath $true
      if (($env:Path -split ';') -notcontains $bin) { $env:Path = "$env:Path;$bin" }
      Write-Host "tenet is on your PATH in new terminals."
    }
  } finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
  }
}

# Under `irm | iex` these would stay set in the window, and a second run would take the root for one the user chose.
$saved = $env:TENET_INSTALL_ROOT, $env:TENET_NODE
try { Invoke-TenetInstaller $Uninstall.IsPresent }
finally { $env:TENET_INSTALL_ROOT, $env:TENET_NODE = $saved }
