$ErrorActionPreference = 'Stop'
$output = Join-Path $env:TEMP ([guid]::NewGuid().ToString() + '.exe')
try {
    & "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /main:LoopbackTests /r:System.Web.dll /r:System.Web.Extensions.dll /r:System.Net.Http.dll /r:System.Windows.Forms.dll "/out:$output" "$PSScriptRoot\SignIn.cs" "$PSScriptRoot\LoopbackTests.cs"
    if ($LASTEXITCODE) { throw 'Compilation failed' }
    & $output
    if ($LASTEXITCODE) { throw 'Loopback test failed' }
} finally {
    if (Test-Path -LiteralPath $output) { Remove-Item -LiteralPath $output }
}
