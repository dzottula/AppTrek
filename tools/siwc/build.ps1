param([Parameter(Mandatory)][string]$Origin)
$ErrorActionPreference = 'Stop'
if ($Origin -cnotmatch '^https://[a-z0-9.-]+(:[0-9]{1,5})?$' -or ([Uri]$Origin).GetLeftPart('Authority') -cne $Origin) {
    throw 'Provide a canonical HTTPS origin without a trailing slash'
}
$source = Join-Path $PSScriptRoot 'SignIn.cs'
$output = Join-Path $PSScriptRoot '../../frontend/public/AppTrek-SignIn.exe'
$config = Join-Path $env:TEMP ( [guid]::NewGuid().ToString() + '.cs' )
try {
    Set-Content -LiteralPath $config -Encoding ascii -Value ('static class Site { public const string Origin = "' + $Origin + '"; }')
    & "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /optimize+ /r:System.Web.dll /r:System.Web.Extensions.dll /r:System.Net.Http.dll /r:System.Windows.Forms.dll "/out:$output" $config $source
    if ($LASTEXITCODE) { throw 'Compilation failed' }
    Get-FileHash -LiteralPath $output
} finally {
    Remove-Item -LiteralPath $config
}
