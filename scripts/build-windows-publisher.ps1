[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string] $OutputDirectory
)

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'The Windows publisher must be built on Windows.' }
$directory = Get-Item -LiteralPath $OutputDirectory
if ($directory -isnot [System.IO.DirectoryInfo]) { throw 'An existing output directory is required.' }
$output = Join-Path $directory.FullName 'csep-windows-publisher.exe'
if (Test-Path -LiteralPath $output) { throw 'The publisher output already exists.' }

$compiler = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
$source = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../native/windows-publisher/Publisher.cs')).Path
& $compiler /nologo /warnaserror /target:exe /platform:x64 /optimize+ /r:System.Runtime.Serialization.dll "/out:$output" $source
if ($LASTEXITCODE -ne 0) { throw 'Windows publisher compilation failed.' }
Write-Output $output
