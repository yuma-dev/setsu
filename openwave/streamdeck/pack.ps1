# builds target\com.setsu.mix.streamDeckPlugin. opening that file installs or updates the plugin in
# stream deck, it never touches profiles or other plugins
# stream deck skips a file whose manifest Version is not higher than the installed one, bump it
param([switch]$Install)
$ErrorActionPreference = 'Stop'
$target = Join-Path $PSScriptRoot '..\target'
New-Item -ItemType Directory -Force $target | Out-Null
$zip = Join-Path $target 'com.setsu.mix.zip'
$plugin = Join-Path $target 'com.setsu.mix.streamDeckPlugin'
Remove-Item $zip, $plugin -ErrorAction SilentlyContinue
# bsdtar writes forward slashes, compress-archive on windows powershell writes backslashes and
# stream deck rejects those
tar -a -c -f $zip -C $PSScriptRoot com.setsu.mix.sdPlugin
if ($LASTEXITCODE) { throw "tar failed" }
Move-Item $zip $plugin
$plugin
if ($Install) { Start-Process $plugin }
