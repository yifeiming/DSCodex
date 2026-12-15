# DSCodex tray: shows every pooled ChatGPT account's quota in the Windows
# notification area (bottom-right of the taskbar).
#
# Started by `node src/cli.mjs tray start`. Safe to launch more than once: a named
# mutex keeps a single instance alive.
#
# Deliberately ASCII-only. PowerShell 5.1 decodes a .ps1 without a BOM using the
# ANSI code page, which turns non-ASCII literals into mojibake; account labels and
# e-mails arrive as UTF-8 JSON at run time and are rendered from there.

param(
  [int]$RefreshSeconds = 60
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$script:ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$script:CliPath = Join-Path (Split-Path -Parent $script:ScriptDir) 'src\cli.mjs'
$script:CodexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }
$script:StateDir = Join-Path $script:CodexHome 'dscodex'
$script:PidFile = Join-Path $script:StateDir 'server.pid'
$script:LogFile = Join-Path $script:StateDir 'server.log'
$script:TrayPidFile = Join-Path $script:StateDir 'tray.pid'
$script:TrayLog = Join-Path $script:StateDir 'tray.log'

$script:NodeExe = $null
$command = Get-Command node -ErrorAction SilentlyContinue
if ($command) { $script:NodeExe = $command.Source }
if (-not $script:NodeExe) {
  $fallback = 'C:\Program Files\nodejs\node.exe'
  if (Test-Path -LiteralPath $fallback) { $script:NodeExe = $fallback }
}

# --- logging --------------------------------------------------------------
# Truncated on every boot so the file always describes the latest attempt. Without
# this, a script that exits before reaching a menu leaves no trace at all.
function Write-TrayLog([string]$message) {
  try {
    Add-Content -LiteralPath $script:TrayLog -Encoding utf8 -Value (
      '{0} {1}' -f (Get-Date -Format 'HH:mm:ss'), $message
    )
  } catch { }
}

try {
  New-Item -ItemType Directory -Force -Path $script:StateDir | Out-Null
  Set-Content -LiteralPath $script:TrayLog -Encoding utf8 -Value (
    '{0} boot pid={1} ps={2}' -f (Get-Date -Format 'HH:mm:ss'), $PID, $PSVersionTable.PSVersion
  )
} catch { }
Write-TrayLog 'importing WinForms'
trap {
  Write-TrayLog ('ERROR {0}' -f $_)
  break
}

# --- single instance -------------------------------------------------------
# The pid file is written by this script rather than by the launcher: Node's
# spawn() pid and the real powershell.exe pid do not always match, so only the
# script itself knows which process to report.
$createdNew = $false
$script:Mutex = [System.Threading.Mutex]::new($true, 'Local\DSCodexTray', [ref]$createdNew)
if (-not $createdNew) {
  Write-TrayLog 'mutex already owned by another instance; exiting'
  return
}
Write-TrayLog ('mutex acquired, writing pid {0}' -f $PID)
try {
  Set-Content -LiteralPath $script:TrayPidFile -Value $PID -Encoding ascii
} catch { }

# --- icons ----------------------------------------------------------------
# Built once and reused: Icon.FromHandle wraps a GDI handle, so recreating them on
# every refresh would leak handles until the tray stops rendering.
function New-DotIcon([int]$red, [int]$green, [int]$blue) {
  $bitmap = [System.Drawing.Bitmap]::new(32, 32)
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $graphics.Clear([System.Drawing.Color]::Transparent)
  $brush = [System.Drawing.SolidBrush]::new([System.Drawing.Color]::FromArgb(255, $red, $green, $blue))
  $graphics.FillEllipse($brush, 3, 3, 26, 26)
  $brush.Dispose()
  $graphics.Dispose()
  return [System.Drawing.Icon]::FromHandle($bitmap.GetHicon())
}

$script:IconOk = New-DotIcon 34 197 94
$script:IconWarn = New-DotIcon 234 179 8
$script:IconBad = New-DotIcon 239 68 68
$script:IconOff = New-DotIcon 148 163 184
Write-TrayLog 'icons built'

# --- formatting -----------------------------------------------------------
function Format-Percent($value) {
  if ($null -eq $value) { return '-' }
  return ('{0}%' -f [math]::Round([double]$value))
}

function Format-Reset($resetAt) {
  if (-not $resetAt) { return '-' }
  $millis = [double]$resetAt
  if ($millis -lt 100000000000) { $millis = $millis * 1000 }
  $delta = $millis - [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  if ($delta -le 0) { return 'due' }
  $minutes = [math]::Round($delta / 60000)
  if ($minutes -lt 60) { return ('{0}m' -f $minutes) }
  $hours = [math]::Floor($minutes / 60)
  if ($hours -lt 48) { return ('{0}h{1:00}m' -f $hours, ($minutes % 60)) }
  return ('{0}d' -f [math]::Round($hours / 24))
}

# --- router state ---------------------------------------------------------
function Get-Health {
  if (-not (Test-Path -LiteralPath $script:PidFile)) { return $null }
  try {
    $state = Get-Content -LiteralPath $script:PidFile -Raw | ConvertFrom-Json
    $url = 'http://127.0.0.1:{0}/{1}/health' -f $state.port, $state.routerToken
    return Invoke-RestMethod -Uri $url -TimeoutSec 3
  } catch {
    return $null
  }
}

function Add-MenuItem {
  param(
    [string]$Text,
    [bool]$Enabled = $true,
    [scriptblock]$Action = $null
  )
  $item = [System.Windows.Forms.ToolStripMenuItem]::new()
  $item.Text = $Text
  $item.Enabled = $Enabled
  if ($Action) { $item.Add_Click($Action) }
  [void]$script:Menu.Items.Add($item)
  return $item
}

function Add-Separator {
  [void]$script:Menu.Items.Add([System.Windows.Forms.ToolStripSeparator]::new())
}

function Start-NodeCli([string]$Arguments, [int]$RefreshAfterSeconds) {
  if (-not $script:NodeExe) { return }
  $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
  $startInfo.FileName = $script:NodeExe
  $startInfo.Arguments = '"{0}" {1}' -f $script:CliPath, $Arguments
  $startInfo.WorkingDirectory = Split-Path -Parent $script:CliPath
  $startInfo.WindowStyle = 'Hidden'
  $startInfo.CreateNoWindow = $true
  $startInfo.UseShellExecute = $false
  try { [void][System.Diagnostics.Process]::Start($startInfo) } catch { return }
  $script:PendingUpdates = $RefreshAfterSeconds
}

function Update-Tray {
  $health = Get-Health
  $script:Menu.Items.Clear()
  $script:SecondsSinceRefresh = 0

  if (-not $health -or -not $health.accounts) {
    $script:Tray.Icon = $script:IconOff
    $script:Tray.Text = 'DSCodex - router not running'
    [void](Add-MenuItem -Text 'Router is offline' -Enabled $false)
    Add-Separator
    [void](Add-MenuItem -Text 'Start router' -Action { Start-NodeCli 'start' 8 })
    [void](Add-MenuItem -Text 'Open server log' -Action { Start-Process notepad.exe $script:LogFile })
    Add-Separator
    [void](Add-MenuItem -Text 'Quit' -Action { $script:Context.ExitThread() })
    return
  }

  $accounts = @($health.accounts.accounts)
  $ready = 0
  $warning = $false
  $broken = $false

  foreach ($account in $accounts) {
    $percent = Format-Percent $account.usedPercent
    $reset = Format-Reset $account.resetAt
    $note = ''
    if ($account.needsLogin) {
      $note = 'needs sign-in'
      $broken = $true
    } elseif ($account.cooldownSeconds -gt 0) {
      $note = ('cooling {0}s' -f $account.cooldownSeconds)
      $warning = $true
    } elseif ($null -ne $account.usedPercent -and $account.usedPercent -ge 100) {
      $note = 'exhausted'
      $warning = $true
    } elseif ($null -ne $account.usedPercent -and $account.usedPercent -ge 90) {
      $note = 'nearly full'
      $warning = $true
    }
    if ($account.available) { $ready++ }

    $plan = '-'
    if ($account.planType) { $plan = $account.planType }
    $text = '{0}   {1}   {2} used   reset {3}   {4}' -f $account.label, $plan, $percent, $reset, $note
    [void](Add-MenuItem -Text $text.Trim() -Enabled $false)
  }

  if ($warning) {
    $summary = '{0} of {1} ready' -f $ready, $accounts.Count
    [void](Add-MenuItem -Text $summary -Enabled $false)
  }

  Add-Separator
  [void](Add-MenuItem -Text 'Refresh quota' -Action { Start-NodeCli 'accounts quota' 6 })
  [void](Add-MenuItem -Text 'Open accounts list' -Action { Start-NodeCli 'accounts list' 0 })
  [void](Add-MenuItem -Text 'Open server log' -Action { Start-Process notepad.exe $script:LogFile })
  Add-Separator
  [void](Add-MenuItem -Text 'Quit' -Action { $script:Context.ExitThread() })

  if ($broken) {
    $script:Tray.Icon = $script:IconBad
  } elseif ($warning) {
    $script:Tray.Icon = $script:IconWarn
  } else {
    $script:Tray.Icon = $script:IconOk
  }

  $tooltip = @()
  foreach ($account in $accounts) {
    $tooltip += ('{0} {1}' -f $account.label, (Format-Percent $account.usedPercent))
  }
  $text = ('DSCodex - ' + ($tooltip -join ' | '))
  if ($text.Length -gt 63) { $text = $text.Substring(0, 60) + '...' }
  $script:Tray.Text = $text
}

# --- wiring ----------------------------------------------------------------
$script:SecondsSinceRefresh = 0
$script:PendingUpdates = 0
$script:Context = [System.Windows.Forms.ApplicationContext]::new()

$script:Tray = [System.Windows.Forms.NotifyIcon]::new()
$script:Tray.Icon = $script:IconOff
$script:Tray.Text = 'DSCodex'
$script:Tray.Visible = $true

$script:Menu = [System.Windows.Forms.ContextMenuStrip]::new()
$script:Tray.ContextMenuStrip = $script:Menu

$script:Tray.Add_MouseClick({
  param($sender, $eventArgs)
  if ($eventArgs.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
    Update-Tray
    $script:Menu.Show([System.Windows.Forms.Cursor]::Position)
  }
})

Update-Tray
Write-TrayLog 'tray visible, first refresh done'

$script:Timer = [System.Windows.Forms.Timer]::new()
$script:Timer.Interval = 1000
$script:Timer.Add_Tick({
  $script:SecondsSinceRefresh++
  if ($script:PendingUpdates -gt 0) {
    $script:PendingUpdates--
    if ($script:PendingUpdates -eq 0) { Update-Tray }
  }
  if ($script:SecondsSinceRefresh -ge $RefreshSeconds) { Update-Tray }
})
$script:Timer.Start()

Write-TrayLog 'entering message loop'
[System.Windows.Forms.Application]::Run($script:Context)
Write-TrayLog 'message loop exited'

$script:Timer.Stop()
$script:Tray.Visible = $false
$script:Tray.Dispose()
$script:Mutex.ReleaseMutex()
try { Remove-Item -LiteralPath $script:TrayPidFile -Force -ErrorAction SilentlyContinue } catch { }
