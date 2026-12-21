[CmdletBinding()]
param(
    [switch]$SkipTests
)

$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$PluginDir = Join-Path $Root "com.openwave.mixer.sdPlugin"
$ManifestPath = Join-Path $PluginDir "manifest.json"
$OutFile = Join-Path $Root "OpenWave.streamDeckPlugin"

Write-Host "1. Validating manifest.json..."
if (-not (Test-Path $ManifestPath)) {
    throw "manifest.json not found at $ManifestPath"
}
$manifest = Get-Content $ManifestPath -Raw | ConvertFrom-Json
if ($manifest.SDKVersion -ne 2) {
    throw "Expected SDKVersion 2, got $($manifest.SDKVersion)"
}
if ($manifest.Nodejs.Version -ne "20") {
    throw "Expected Nodejs.Version '20', got $($manifest.Nodejs.Version)"
}

function Assert-PluginFile([string]$RelPath) {
    $full = Join-Path $PluginDir $RelPath
    if (-not (Test-Path $full)) {
        throw "Referenced plugin file missing: $RelPath"
    }
}

function Assert-PluginIcon([string]$RelNoExt) {
    $png = Join-Path $PluginDir "$RelNoExt.png"
    $svg = Join-Path $PluginDir "$RelNoExt.svg"
    if (-not ((Test-Path $png) -or (Test-Path $svg))) {
        throw "Referenced icon missing (.png or .svg): $RelNoExt"
    }
}

Assert-PluginFile $manifest.CodePath
Assert-PluginFile $manifest.PropertyInspectorPath
Assert-PluginIcon $manifest.Icon
Assert-PluginIcon $manifest.CategoryIcon
foreach ($action in $manifest.Actions) {
    Assert-PluginIcon $action.Icon
    foreach ($state in $action.States) {
        Assert-PluginIcon $state.Image
    }
}
Write-Host "   OK: $($manifest.Name) v$($manifest.Version) ($($manifest.Actions.Count) actions)"

if (-not $SkipTests) {
    Write-Host "2. Running Node.js unit tests..."
    $testFile = Join-Path $Root "test/plugin.test.mjs"
    & node --test $testFile
    if ($LASTEXITCODE -ne 0) {
        throw "Unit tests failed with exit code $LASTEXITCODE"
    }
}

Write-Host "3. Packaging OpenWave.streamDeckPlugin..."
if (Test-Path $OutFile) {
    Remove-Item $OutFile -Force
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::Open($OutFile, [System.IO.Compression.ZipArchiveMode]::Create)
try {
    $pluginFolderName = Split-Path -Leaf $PluginDir
    Get-ChildItem -Path $PluginDir -Recurse -File | ForEach-Object {
        $rel = $_.FullName.Substring($PluginDir.Length + 1).Replace('\', '/')
        $entryName = "$pluginFolderName/$rel"
        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
            $zip,
            $_.FullName,
            $entryName,
            [System.IO.Compression.CompressionLevel]::Optimal
        ) | Out-Null
    }
} finally {
    $zip.Dispose()
}

$sizeKb = [Math]::Round((Get-Item $OutFile).Length / 1KB, 1)
Write-Host "   Packed: $OutFile ($sizeKb KB)"
