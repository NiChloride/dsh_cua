<#
.SYNOPSIS
  Unattended UIA responder for DSH approval cards during Windows CUA demos.
  Uses UIAutomationClient (never SendInput) so it never triggers yield/emergency-stop
  and remains functional even when the Windows session is locked.
#>
param(
  [string]$SessionMarker = 'CUA-DEMO',
  [string]$Plan = 'reject,approve,approve',
  [int]$TimeoutSec = 180,
  [string]$DumpPath = 'demo-output\uia-responder-log.txt'
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

# Force array even for single-element plan (avoids PS string indexing bug)
$actions = @($Plan.Split(',') | ForEach-Object { $_.Trim().ToLowerInvariant() } | Where-Object { $_ -ne '' })

# Construct Chinese UI strings via Unicode code points (PS 5.1 ANSI-safe without BOM)
$ZH_SUBMIT = -join ([char]0x63D0, [char]0x4EA4)
$ZH_EXPAND_MORE = -join ([char]0x5C55, [char]0x5F00, [char]0x5176, [char]0x4F59)
$DSH_SUFFIX_REGEX = [regex]('\u2014 DeepSeek Harness$')

$logLines = New-Object System.Collections.Generic.List[string]
function Write-Log([string]$msg) {
  $line = "[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss.fff'), $msg
  $logLines.Add($line)
  Write-Host $line
}

function Find-DshBrowserWindow {
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $cond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ClassNameProperty,
    'Chrome_WidgetWin_1'
  )
  $wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)
  foreach ($w in $wins) {
    $name = $w.Current.Name
    if ($name -and $DSH_SUFFIX_REGEX.IsMatch($name)) {
      return $w
    }
  }
  return $null
}

function Select-DemoSession([System.Windows.Automation.AutomationElement]$win, [string]$marker) {
  # Expand collapsed sidebar sections first
  $btnCond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Button
  )
  $btns = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
  foreach ($b in $btns) {
    if ($b.Current.Name -and $b.Current.Name.Contains($ZH_EXPAND_MORE)) {
      $p = $null
      if ($b.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$p)) {
        $p.Invoke()
        Start-Sleep -Milliseconds 300
      }
    }
  }

  $treeCond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::TreeItem
  )
  $items = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $treeCond)
  foreach ($it in $items) {
    if ($it.Current.Name -and $it.Current.Name.IndexOf($marker, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
      $sel = $null
      if ($it.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$sel)) {
        $sel.Select()
        Write-Log "Selected TreeItem session: $($it.Current.Name)"
        return $true
      }
    }
  }
  return $false
}

function Answer-ApprovalCard([System.Windows.Automation.AutomationElement]$win, [string]$choice) {
  $targetLabel = if ($choice -eq 'approve') { 'Approve' } else { 'Reject' }
  $radioCond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::RadioButton
  )
  $radios = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $radioCond)
  $targetRadio = $null
  foreach ($r in $radios) {
    if ($r.Current.Name -and $r.Current.Name.IndexOf($targetLabel, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
      $targetRadio = $r
      break
    }
  }
  if (-not $targetRadio) { return $false }

  $btnCond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Button
  )

  for ($attempt = 0; $attempt -lt 10; $attempt++) {
    # Must use InvokePattern.Invoke on RadioButton so React state updates
    $inv = $null
    if ($targetRadio.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$inv)) {
      $inv.Invoke()
    }
    Start-Sleep -Milliseconds 250

    $btns = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
    foreach ($b in $btns) {
      $n = $b.Current.Name
      if ($n -and ($n -eq 'Submit' -or $n.Contains($ZH_SUBMIT))) {
        if ($b.Current.IsEnabled) {
          $subInv = $null
          if ($b.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$subInv)) {
            $subInv.Invoke()
            Write-Log "Answered approval card with '$targetLabel' and clicked Submit ($n)"
            Start-Sleep -Milliseconds 800
            return $true
          }
        }
      }
    }
  }
  return $false
}

$deadline = (Get-Date).AddSeconds($TimeoutSec)
$step = 0
Write-Log "Starting UIA responder: marker=$SessionMarker plan=$($actions -join ',')"

while ($step -lt $actions.Length -and (Get-Date) -lt $deadline) {
  $win = Find-DshBrowserWindow
  if (-not $win) {
    Start-Sleep -Milliseconds 500
    continue
  }

  [void](Select-DemoSession -win $win -marker $SessionMarker)

  if (Answer-ApprovalCard -win $win -choice $actions[$step]) {
    $step++
  } else {
    Start-Sleep -Milliseconds 500
  }
}

$dumpDir = Split-Path -Parent $DumpPath
if ($dumpDir -and -not (Test-Path $dumpDir)) {
  New-Item -ItemType Directory -Path $dumpDir -Force | Out-Null
}
[System.IO.File]::WriteAllLines($DumpPath, $logLines, [System.Text.Encoding]::UTF8)

if ($step -lt $actions.Length) {
  Write-Log "Timed out after completing $step/$($actions.Length) approvals."
  exit 1
}
Write-Log "Completed all $($actions.Length) scripted approvals."
