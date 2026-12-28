param(
  [int]$YieldQuietMs = 2500,
  [int]$DoubleEscWindowMs = 800,
  [int]$TextEventIntervalMs = 2
)

$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

try {
  $csPath = Join-Path $PSScriptRoot 'CuaNative.cs'
  $src = [System.IO.File]::ReadAllText($csPath, [System.Text.Encoding]::UTF8)
  $refs = @('System.Drawing.dll', 'System.Windows.Forms.dll', 'System.Web.Extensions.dll')
  Add-Type -TypeDefinition $src -Language CSharp -ReferencedAssemblies $refs
  [DshWindowsCua.CuaNative]::Run($YieldQuietMs, $DoubleEscWindowMs, $TextEventIntervalMs)
} catch {
  $msg = $_.Exception.Message
  if ($_.Exception.InnerException) {
    $msg = $msg + ': ' + $_.Exception.InnerException.Message
  }
  $payload = @{ type = 'event'; event = 'fatal'; message = $msg } | ConvertTo-Json -Compress
  [Console]::Out.WriteLine($payload)
  [Console]::Out.Flush()
  exit 1
}
