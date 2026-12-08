[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string] $OutputDirectory
)

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'The script broker must be built on Windows.' }
$directory = Get-Item -LiteralPath $OutputDirectory
if ($directory -isnot [System.IO.DirectoryInfo]) { throw 'An existing output directory is required.' }
$output = Join-Path $directory.FullName 'csep-script-broker.exe'
if (Test-Path -LiteralPath $output) { throw 'The script broker output already exists.' }

$compiler = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
$source = Join-Path $PSScriptRoot '../native/windows-script-broker'
$sources = @('ScriptBroker.cs', 'WindowsProcess.cs', 'WindowsIsolation.cs') | ForEach-Object {
    (Resolve-Path -LiteralPath (Join-Path $source $_)).Path
}
& $compiler /nologo /warnaserror /target:exe /platform:x64 /optimize+ "/out:$output" @sources
if ($LASTEXITCODE -ne 0) { throw 'Script broker compilation failed.' }
Write-Output $output
