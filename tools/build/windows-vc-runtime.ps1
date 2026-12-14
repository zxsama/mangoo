# Windows x64 packaging only. Discover licensed app-local CRT payloads through
# Visual Studio Setup, and inspect the finished package with Microsoft's PE tools.
param([Parameter(Mandatory=$true)][string]$PackageDirectory)
$ErrorActionPreference = 'Stop'
$root = (Get-Item -LiteralPath $PackageDirectory).FullName
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
$installations = @(& $vswhere -all -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath)
if ($LASTEXITCODE -ne 0 -or !$installations) { throw 'Install Visual Studio C++ x64 build tools and their redistributable files' }
function VersionFolders([string]$parent) {
    if (Test-Path -LiteralPath $parent) {
        Get-ChildItem -LiteralPath $parent -Directory | Where-Object { $_.Name -match '^\d+(\.\d+){1,3}$' }
    }
}
$toolsets = @(foreach ($installation in $installations) { VersionFolders (Join-Path $installation 'VC\Tools\MSVC') })
$dumpbin = $toolsets | Sort-Object { [version]$_.Name } -Descending | ForEach-Object {
    Join-Path $_.FullName 'bin\Hostx64\x64\dumpbin.exe'
} | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1

$redists = @(foreach ($installation in $installations) { VersionFolders (Join-Path $installation 'VC\Redist\MSVC') })
$crtDirectory = $redists | Sort-Object { [version]$_.Name } -Descending | ForEach-Object {
    $x64 = Join-Path $_.FullName 'x64'
    if (Test-Path -LiteralPath $x64) {
        Get-ChildItem -LiteralPath $x64 -Directory | Where-Object { $_.Name -match '^Microsoft\.VC\d+\.CRT$' }
    }
} | Select-Object -First 1
$kits = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows Kits\Installed Roots').KitsRoot10
$signtool = VersionFolders (Join-Path $kits 'bin') | Sort-Object { [version]$_.Name } -Descending | ForEach-Object {
    Join-Path $_.FullName 'x64\signtool.exe'
} | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
if (!$dumpbin -or !$crtDirectory -or !$signtool) { throw 'Windows packaging requires VS C++ x64 CRT Redist, dumpbin and Windows SDK signtool' }

function RelativePath([string]$file) {
    return $file.Substring($root.Length + 1).Replace('\','/')
}

function RuntimeImports([string]$file) {
    $lines = @(& $dumpbin /NOLOGO /HEADERS /DEPENDENTS $file)
    if ($LASTEXITCODE -ne 0) { throw "Cannot inspect PE image: $file" }
    if (!($lines -match '^\s*8664\s+')) { throw "Expected x64 PE image: $file" }
    # /DEPENDENTS includes ordinary and delay-load imports. The UCRT API sets
    # ship with the supported operating systems and are not VC Redist payloads.
    $imports = foreach ($line in $lines) {
        if ($line -match '^\s*((?:vcruntime|msvcp|msvcr|concrt|vccorlib|vcomp|vcamp)\d+[a-z0-9_]*\.dll)\s*$') {
            $Matches[1].ToLowerInvariant()
        }
    }
    $imports | Sort-Object -Unique
}

function FileHash([string]$file) {
    $stream = [IO.File]::OpenRead($file)
    $digest = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($digest.ComputeHash($stream)).Replace('-','').ToLowerInvariant() }
    finally { $digest.Dispose(); $stream.Dispose() }
}

$installed = @{}
function InstallRuntime([string]$directory, [string]$name) {
    $destination = Join-Path $directory $name
    if ($installed.ContainsKey($destination)) { return }
    $source = Join-Path $crtDirectory.FullName $name
    if (!(Test-Path -LiteralPath $source -PathType Leaf)) { throw "Required release DLL missing from official x64 CRT Redist: $source" }
    # signtool without /a verifies the embedded Authenticode signature.
    # Get-AuthenticodeSignature can prefer an OS catalog for this same file.
    & $signtool verify /pa /all /q $source
    if ($LASTEXITCODE -ne 0) { throw "Invalid embedded Authenticode signature: $source" }
    $certificate = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2 ([System.Security.Cryptography.X509Certificates.X509Certificate]::CreateFromSignedFile($source))
    if ($certificate.Subject -notmatch '(^|,\s*)O=Microsoft Corporation(,|$)') { throw "Unexpected runtime publisher: $($certificate.Subject)" }
    $dependencies = @(RuntimeImports $source)
    Copy-Item -LiteralPath $source -Destination $destination -Force
    $hash = FileHash $source
    if ((FileHash $destination) -ne $hash) { throw "Runtime changed while packaging: $destination" }
    $installed[$destination] = [ordered]@{
        file = RelativePath $destination
        source = $source
        sha256 = $hash
        signer = $certificate.Subject
        signerThumbprint = $certificate.Thumbprint
        version = (Get-Item -LiteralPath $source).VersionInfo.FileVersion
        imports = $dependencies
    }
    foreach ($dependency in $dependencies) { InstallRuntime $directory $dependency }
}

$binaries = @()
$images = @(Get-ChildItem -LiteralPath $root -Recurse -File | Where-Object { $_.Extension -in '.dll','.exe','.node' })
foreach ($file in $images) {
    $relative = RelativePath $file.FullName
    $imports = @(RuntimeImports $file.FullName)
    $external = $relative -match '^resources/core/bundled-plugins/' -and
                $relative -notmatch '^resources/core/bundled-plugins/com\.mangoo\.(ppm-decoder|fake-sync)/'
    $binaries += [ordered]@{ file = $relative; vcImports = $imports; externalPlugin = $external }
    if (!$imports.Count) { continue }
    if ($external) {
        # The caller supplied this independently distributed plugin. Its strict
        # manifest inventory cannot be supplemented with unmanifested DLLs.
        Write-Warning "External plugin $relative declares its own system prerequisites: $($imports -join ', ')"
        continue
    }
    if ($relative -eq 'resources/core/mangoo_explorer_thumbnails.dll' -or $relative -match '^resources/core/bundled-plugins/') {
        throw "This component is loaded outside Core and needs the static CRT release build: $relative ($($imports -join ', ')). Run node tools/build/build-bundled-plugins.mjs --release-profile and rebuild release Core."
    }
    foreach ($name in $imports) { InstallRuntime $file.DirectoryName $name }
}
$report = [ordered]@{ schemaVersion = 1; binaries = $binaries; files = @($installed.Values | Sort-Object { $_.file }) }
$reportPath = Join-Path (Split-Path -Parent $root) 'windows-runtime-report.json'
[IO.File]::WriteAllText($reportPath, ($report | ConvertTo-Json -Depth 6), (New-Object Text.UTF8Encoding($false)))
Write-Output "[desktop-package] inspected $($images.Count) x64 PE images; staged $($installed.Count) VC runtime files. $reportPath"
