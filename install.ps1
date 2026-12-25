# Installs Easy Browser Use for the current Windows user, without admin rights:
#   irm https://raw.githubusercontent.com/LeeorNahum/easy-browser-use-skill/main/install.ps1 | iex
# It downloads the latest release's program, checks it against the release's checksums and has it install itself.
& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue' # the progress bar makes the download many times slower
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $release = if ($env:EBU_RELEASE_SOURCE) { $env:EBU_RELEASE_SOURCE } else { 'https://github.com/LeeorNahum/easy-browser-use-skill/releases/latest/download' }
  # The computer's own architecture, also from a 32-bit or an emulated PowerShell
  $cpu = (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Environment').PROCESSOR_ARCHITECTURE
  $asset = if ($cpu -eq 'ARM64') { 'easy-browser-use-windows-arm64.exe' } elseif ($cpu -eq 'AMD64') { 'easy-browser-use-windows-x64.exe' } else { throw "Easy Browser Use has no program for this processor ($cpu)." }
  $folder = Join-Path ([IO.Path]::GetTempPath()) ('easy-browser-use-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
  New-Item -ItemType Directory $folder | Out-Null
  try {
    $program = Join-Path $folder 'easy-browser-use.exe'
    $sums = Join-Path $folder 'SHA256SUMS'
    Invoke-WebRequest "$release/SHA256SUMS" -OutFile $sums -UseBasicParsing
    Invoke-WebRequest "$release/$asset" -OutFile $program -UseBasicParsing
    $expected = (Get-Content $sums | Where-Object { $_ -match "^([0-9a-f]{64})\s+\*?$([regex]::Escape($asset))$" } | ForEach-Object { $Matches[1] })
    if (-not $expected) { throw "The release lists no checksum for $asset." }
    # .NET's own, since Get-FileHash is missing where another PowerShell's modules shadow this one's
    $stream = [IO.File]::OpenRead($program)
    try { $actual = -join ([Security.Cryptography.SHA256]::Create().ComputeHash($stream) | ForEach-Object { $_.ToString('x2') }) } finally { $stream.Dispose() }
    if ($actual -ne $expected) { throw 'The download does not match its checksum, so nothing was installed. Run this again.' }
    # A copy of version 3 moves through the bridge in server/setup.mjs, which keeps whose the open tabs are. This block goes with it.
    $state = if ($env:EBU_STATE_DIR) { $env:EBU_STATE_DIR } else { Join-Path $env:LOCALAPPDATA 'easy-browser-use' }
    $old = Join-Path $state 'app\package.json'
    if ((Test-Path $old) -and (Get-Content $old -Raw) -match '"version":\s*"3\.') {
      $version = (& $program --version).Split(' ')[-1]
      $source = if ($env:EBU_RELEASE_SOURCE) { "$env:EBU_RELEASE_SOURCE/source" } else { "https://raw.githubusercontent.com/LeeorNahum/easy-browser-use-skill/v$version" }
      New-Item -ItemType Directory (Join-Path $folder 'server') | Out-Null
      foreach ($file in 'package.json', 'server/setup.mjs') { Invoke-WebRequest "$source/$file" -OutFile (Join-Path $folder $file) -UseBasicParsing }
      # Version 3 runs on Node, and its native host names which
      $host3 = Join-Path $state 'native-host.cmd'
      $node = if ((Test-Path $host3) -and (Get-Content $host3 -Raw) -match '"([^"]*node\.exe)"' -and (Test-Path $Matches[1])) { $Matches[1] } else { 'node' }
      & $node (Join-Path $folder 'server\setup.mjs') install
      return
    }
    # The block ends here.
    & $program install
  } finally { Remove-Item -Recurse -Force $folder -ErrorAction SilentlyContinue }
}
