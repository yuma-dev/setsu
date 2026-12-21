#Requires -Version 7.0
param(
    [string]$WixPath = 'wix',
    [ValidateSet('x64','arm64')]
    [string]$Platform = 'x64',
    [switch]$SkipMsi
)

$ErrorActionPreference = 'Stop'
$architecture = if ($Platform -eq 'arm64') { 'aarch64-pc-windows-msvc' } else { 'x86_64-pc-windows-msvc' }
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$release = Join-Path $repo 'target/windows-release'
$stage = Join-Path $release ('stage-' + [guid]::NewGuid().ToString('N'))

function Invoke-BuildTool($Tool, $Arguments) {
    & $Tool @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Tool failed with exit code $LASTEXITCODE." }
}

function Read-UpstreamLicense($Package, $Folder, $Cache) {
    $vcsFile = Join-Path $Folder '.cargo_vcs_info.json'
    if ($Package.repository -notmatch '^https://github\.com/([\w.-]+)/([\w.-]+)' -or
        !(Test-Path -LiteralPath $vcsFile)) {
        throw "No license text found for $($Package.name) $($Package.version)."
    }

    $githubProject = "$($Matches[1])/$($Matches[2] -replace '\.git$', '')"
    $vcs = Get-Content -LiteralPath $vcsFile -Raw | ConvertFrom-Json
    $revision = $vcs.git.sha1
    if ($revision -notmatch '^[0-9a-f]{40}$') {
        throw "No source revision found for $($Package.name) $($Package.version)."
    }

    $root = "https://raw.githubusercontent.com/$githubProject/$revision"
    $sources = @($root)
    if ($vcs.path_in_vcs -match '^[\w.-]+(/[\w.-]+)*$' -and
        ($vcs.path_in_vcs -split '/') -notcontains '..') {
        $sources = @("$root/$($vcs.path_in_vcs)", $root)
    }
    $names = @('LICENSE-MIT', 'LICENSE-APACHE', 'LICENSE', 'LICENSE.md', 'NOTICE')
    foreach ($id in ($Package.license -split '[\s()]+' | Where-Object {
        $_ -cmatch '^[A-Za-z0-9][A-Za-z0-9.+-]*$' -and $_ -cnotin @('AND', 'OR', 'WITH')
    } | Select-Object -Unique)) {
        $names += "LICENSES/$id.txt", "LICENSES/$id.md"
    }
    foreach ($source in $sources) {
        $key = "$source|$($Package.license)"
        if (!$Cache.ContainsKey($key)) {
            $Cache[$key] = @(foreach ($name in $names) {
                try {
                    $response = Invoke-WebRequest -Uri "$source/$name" -TimeoutSec 20
                    [pscustomobject]@{ Name = $name; Text = $response.Content }
                } catch {
                    if ($_.Exception.Response.StatusCode -ne 404) { throw }
                }
            })
        }
        if ($Cache[$key].Count) {
            return $Cache[$key]
        }
    }
    throw "No license text found in $root for $($Package.name) $($Package.version)."
}

Push-Location -LiteralPath $repo
try {
    if (-not $SkipMsi) {
        $null = Get-Command $WixPath -CommandType Application
    }
    Invoke-BuildTool cargo @('build', '--locked', '--release', '--bins', '--target', $architecture)
    $metadata = (Invoke-BuildTool cargo @(
        'metadata', '--locked', '--format-version', '1', '--filter-platform', $architecture
    ) | ConvertFrom-Json)
    $application = $metadata.packages | Where-Object id -EQ $metadata.resolve.root
    if ($application.version -notmatch '^\d+\.\d+\.\d+$') {
        throw 'Use a three-part Cargo version for Windows Installer.'
    }

    New-Item -ItemType Directory -Force -Path $stage | Out-Null
    $binaries = Join-Path $metadata.target_directory "$architecture/release"
    foreach ($file in 'openwave.exe', 'openwave-vst-worker.exe', 'openwave-vdev.exe') {
        Copy-Item -LiteralPath (Join-Path $binaries $file) -Destination $stage
    }
    Copy-Item -LiteralPath LICENSE -Destination $stage
    $sdPluginSrc = Join-Path $repo 'streamdeck-plugin/OpenWave.streamDeckPlugin'
    if (Test-Path -LiteralPath $sdPluginSrc) {
        Copy-Item -LiteralPath $sdPluginSrc -Destination $stage
    } else {
        throw "Stream Deck plugin package not found at $sdPluginSrc. Run streamdeck-plugin/pack.ps1 first."
    }

    $resolved = @($metadata.resolve.nodes.id)
    $licenseCache = @{}
    $noticePath = Join-Path $stage 'THIRD-PARTY-NOTICES.txt'
    $writer = [System.IO.StreamWriter]::new($noticePath, $false, [System.Text.UTF8Encoding]::new($false))
    try {
        $writer.WriteLine('OpenWave third-party notices')
        foreach ($package in $metadata.packages | Where-Object {
            $_.id -in $resolved -and $_.id -ne $metadata.resolve.root
        } | Sort-Object name, version) {
            $folder = Split-Path -Parent $package.manifest_path
            $files = @(Get-ChildItem -LiteralPath $folder -File | Where-Object {
                $_.Name -match '^(LICEN[CS]E|COPYING|NOTICE|UNLICENSE|COPYRIGHT|PATENTS|THIRD[-_ ]PARTY)(?:$|[-_. ])'
            })
            if ($package.license_file) {
                $declared = Get-Item -LiteralPath (Join-Path $folder $package.license_file)
                if ($declared.FullName -notin $files.FullName) { $files += $declared }
            }
            $licenseFolder = Join-Path $folder 'LICENSES'
            if (Test-Path -LiteralPath $licenseFolder -PathType Container) {
                $files += @(Get-ChildItem -LiteralPath $licenseFolder -File)
            }
            $writer.WriteLine()
            $writer.WriteLine("$($package.name) $($package.version) | $($package.license) | $($package.repository)")
            if (!$files.Count) {
                foreach ($license in Read-UpstreamLicense $package $folder $licenseCache) {
                    $writer.WriteLine("--- $($license.Name) ---")
                    $writer.WriteLine($license.Text)
                }
            }
            foreach ($file in $files | Sort-Object Name) {
                $writer.WriteLine("--- $($file.Name) ---")
                $writer.WriteLine((Get-Content -LiteralPath $file.FullName -Raw))
            }
        }
        $bundledAssets = @(
            @{ Name = 'Inter Font (ui/fonts/Inter-OFL.txt)'; License = 'SIL OFL 1.1'; Path = (Join-Path $repo 'ui/fonts/Inter-OFL.txt') },
            @{ Name = 'Lucide Icons (ui/icons/LICENSE)'; License = 'ISC'; Path = (Join-Path $repo 'ui/icons/LICENSE') }
        )
        foreach ($asset in $bundledAssets) {
            if (Test-Path -LiteralPath $asset.Path) {
                $writer.WriteLine()
                $writer.WriteLine("$($asset.Name) | $($asset.License)")
                $writer.WriteLine("--- $(Split-Path -Leaf $asset.Path) ---")
                $writer.WriteLine((Get-Content -LiteralPath $asset.Path -Raw))
            }
        }
    } finally {
        $writer.Dispose()
    }

    $name = "OpenWave-$($application.version)-win-$Platform"
    $artifacts = @()
    if (-not $SkipMsi) {
        Copy-Item -LiteralPath (Join-Path $binaries 'openwave-vdev-svc.exe') -Destination $stage
        $msi = Join-Path $release "$name.msi"
        $icon = Join-Path $repo 'assets/openwave.ico'
        $licenseRtf = Join-Path $release "license-$Platform.rtf"
        $licenseText = (Get-Content -LiteralPath (Join-Path $repo 'LICENSE') -Raw).TrimEnd()
        $rtfBody = ($licenseText -replace '\\', '\\' -replace '\{', '\{' -replace '\}', '\}' -replace "`r?`n", "\par`r`n")
        $rtfContent = "{\rtf1\ansi\deff0{\fonttbl{\f0 Segoe UI;}}\f0\fs18 $rtfBody}"
        [System.IO.File]::WriteAllText($licenseRtf, $rtfContent, [System.Text.Encoding]::ASCII)
        try {
            Invoke-BuildTool $WixPath @(
                'build', '-arch', $Platform, '-ext', 'WixToolset.UI.wixext',
                '-d', "Payload=$stage", '-d', "OpenWaveVersion=$($application.version)",
                '-d', "IconPath=$icon", '-d', "LicenseRtf=$licenseRtf",
                '-o', $msi, (Join-Path $PSScriptRoot 'OpenWave.wxs')
            )
        } finally {
            Remove-Item -LiteralPath $licenseRtf -ErrorAction SilentlyContinue
        }
        Copy-Item -LiteralPath $msi -Destination $stage
        $artifacts += $msi
    }
    $zip = Join-Path $release "$name-portable.zip"
    $portableFiles = Get-ChildItem -LiteralPath $stage | Where-Object Name -NE 'openwave-vdev-svc.exe'
    Compress-Archive -LiteralPath $portableFiles.FullName -DestinationPath $zip -Force
    $artifacts += $zip

    $releasePlugin = Join-Path $release 'OpenWave.streamDeckPlugin'
    Copy-Item -LiteralPath $sdPluginSrc -Destination $releasePlugin -Force
    $artifacts += $releasePlugin

    Get-FileHash -LiteralPath $artifacts -Algorithm SHA256
} finally {
    if (Test-Path -LiteralPath $stage) {
        $resolvedStage = (Resolve-Path -LiteralPath $stage).Path
        if ($resolvedStage -ne $stage -or
            !$resolvedStage.StartsWith($release + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
            throw "Unexpected packaging staging path $resolvedStage."
        }
        Remove-Item -LiteralPath $resolvedStage -Recurse -Force
    }
    Pop-Location
}
