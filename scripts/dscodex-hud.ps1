# DSCodex HUD: a borderless always-on-top strip pinned to the taskbar's top edge,
# showing each pooled account's 5-hour and weekly quota as plain text.
#
# Windows 11 (build 22621+) removed DeskBand, so a real "embed into the taskbar"
# toolbar is not available without third-party shell hacks. A small topmost window
# docked against Screen.WorkingArea looks the same and survives Windows updates.
#
# Started by `node src/cli.mjs hud start` through a generated VBS, so it does not
# inherit the launching console.
#
# NOTE: this file is saved as UTF-8 with BOM on purpose. PowerShell 5.1 decodes a
# BOM-less script with the ANSI code page and the Chinese labels below would turn
# into mojibake.

param(
  [int]$RefreshSeconds = 30
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$script:ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$script:CliPath = Join-Path (Split-Path -Parent $script:ScriptDir) 'src\cli.mjs'
$script:CodexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }
$script:StateDir = Join-Path $script:CodexHome 'dscodex'
$script:PidFile = Join-Path $script:StateDir 'server.pid'
$script:HudPidFile = Join-Path $script:StateDir 'hud.pid'
$script:LogFile = Join-Path $script:StateDir 'hud.log'
$script:ManualPosition = $false
$script:Dragging = $false

function Write-HudLog([string]$message) {
  try {
    Add-Content -LiteralPath $script:LogFile -Encoding utf8 -Value (
      '{0} {1}' -f (Get-Date -Format 'HH:mm:ss'), $message
    )
  } catch { }
}

try {
  New-Item -ItemType Directory -Force -Path $script:StateDir | Out-Null
  Set-Content -LiteralPath $script:LogFile -Encoding utf8 -Value (
    '{0} boot pid={1}' -f (Get-Date -Format 'HH:mm:ss'), $PID
  )
} catch { }
trap {
  Write-HudLog ('ERROR {0}' -f $_)
  break
}

# --- single instance -------------------------------------------------------
$createdNew = $false
$script:Mutex = [System.Threading.Mutex]::new($true, 'Local\DSCodexHud', [ref]$createdNew)
if (-not $createdNew) {
  Write-HudLog 'mutex already owned; exiting'
  return
}
try { Set-Content -LiteralPath $script:HudPidFile -Value $PID -Encoding ascii } catch { }
Write-HudLog ('pid {0} claimed hud mutex' -f $PID)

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

function Format-Percent($value) {
  if ($null -eq $value) { return '--' }
  return ('{0}%' -f [math]::Round([double]$value))
}

function Get-HudLines {
  $health = Get-Health
  if (-not $health -or -not $health.accounts) {
    return @('DSCodex · 路由未运行')
  }
  $accounts = @($health.accounts.accounts)
  if ($accounts.Count -eq 0) { return @('DSCodex · 未配置账号') }

  $lines = @()
  foreach ($account in $accounts) {
    $name = [string]$account.label
    if ($name.Length -gt 10) { $name = $name.Substring(0, 10) }
    $fiveHour = Format-Percent $account.usedPercent
    $weekly = Format-Percent $account.weeklyPercent
    $note = ''
    if ($account.needsLogin) { $note = ' 需重新登录' }
    elseif ($account.cooldownSeconds -gt 0) { $note = (' 冷却{0}s' -f $account.cooldownSeconds) }
    $lines += ('{0}  5小时 {1}  本周 {2}{3}' -f $name, $fiveHour, $weekly, $note)
  }
  return $lines
}

# --- window ---------------------------------------------------------------
$script:Form = [System.Windows.Forms.Form]::new()
$script:Form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$script:Form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$script:Form.TopMost = $true
$script:Form.ShowInTaskbar = $false
$script:Form.AutoScaleMode = [System.Windows.Forms.AutoScaleMode]::None
$script:Form.BackColor = [System.Drawing.Color]::FromArgb(216, 228, 240)
$script:Form.AutoSize = $true
$script:Form.AutoSizeMode = [System.Windows.Forms.AutoSizeMode]::GrowAndShrink
$script:Form.MinimizeBox = $false
$script:Form.MaximizeBox = $false

$script:Label = [System.Windows.Forms.Label]::new()
$script:Label.AutoSize = $true
$script:Label.Margin = [System.Windows.Forms.Padding]::new(0)
$script:Label.Padding = [System.Windows.Forms.Padding]::new(12, 5, 12, 5)
$script:Label.ForeColor = [System.Drawing.Color]::FromArgb(24, 32, 44)
$script:Label.Font = [System.Drawing.Font]::new('Microsoft YaHei UI', 9)
$script:Label.Text = 'DSCodex · 加载中'
$script:Form.Controls.Add($script:Label)

function Place-Hud {
  if ($script:ManualPosition) { return }
  $work = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
  $script:Form.Left = $work.Right - $script:Form.Width - 10
  $script:Form.Top = $work.Bottom - $script:Form.Height
}

function Update-Hud {
  $lines = Get-HudLines
  $script:Label.Text = ($lines -join "`r`n")
  $script:Form.PerformLayout()
  Place-Hud
}

# --- interaction ----------------------------------------------------------
$script:Menu = [System.Windows.Forms.ContextMenuStrip]::new()
$refreshItem = $script:Menu.Items.Add('刷新额度')
$refreshItem.Add_Click({
  if (Test-Path -LiteralPath $script:NodeExe) {
    $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
    $startInfo.FileName = $script:NodeExe
    $startInfo.Arguments = '"{0}" accounts quota' -f $script:CliPath
    $startInfo.WorkingDirectory = Split-Path -Parent $script:CliPath
    $startInfo.WindowStyle = 'Hidden'
    $startInfo.CreateNoWindow = $true
    $startInfo.UseShellExecute = $false
    try { [void][System.Diagnostics.Process]::Start($startInfo) } catch { }
    $script:PendingRefresh = 8
  }
})
$script:Menu.Items.Add([System.Windows.Forms.ToolStripSeparator]::new()) | Out-Null
$resetItem = $script:Menu.Items.Add('贴回任务栏右下角')
$resetItem.Add_Click({
  $script:ManualPosition = $false
  Place-Hud
})
$script:Menu.Items.Add([System.Windows.Forms.ToolStripSeparator]::new()) | Out-Null
$quitItem = $script:Menu.Items.Add('退出')
$quitItem.Add_Click({ $script:Form.Close() })

$script:Label.ContextMenuStrip = $script:Menu
$script:Form.ContextMenuStrip = $script:Menu

$script:Label.Add_MouseDown({
  param($sender, $eventArgs)
  if ($eventArgs.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
    $script:Dragging = $true
    $script:DragX = $eventArgs.X
    $script:DragY = $eventArgs.Y
  }
})
$script:Label.Add_MouseMove({
  param($sender, $eventArgs)
  if (-not $script:Dragging) { return }
  $script:ManualPosition = $true
  $script:Form.Left += ($eventArgs.X - $script:DragX)
  $script:Form.Top += ($eventArgs.Y - $script:DragY)
})
$script:Label.Add_MouseUp({ $script:Dragging = $false })
$script:Label.Add_DoubleClick({ Update-Hud })

# --- start ----------------------------------------------------------------
$command = Get-Command node -ErrorAction SilentlyContinue
$script:NodeExe = if ($command) { $command.Source } else { 'C:\Program Files\nodejs\node.exe' }
$script:PendingRefresh = 0

$script:Form.Add_Shown({
  Update-Hud
  Write-HudLog ('hud shown at {0},{1} size {2}x{3}' -f $script:Form.Left, $script:Form.Top, $script:Form.Width, $script:Form.Height)
})

$script:Timer = [System.Windows.Forms.Timer]::new()
$script:Timer.Interval = 1000
$script:Timer.Add_Tick({
  $script:Ticks += 1
  if ($script:PendingRefresh -gt 0) {
    $script:PendingRefresh -= 1
    if ($script:PendingRefresh -eq 0) { Update-Hud }
  }
  if (($script:Ticks % $RefreshSeconds) -eq 0) { Update-Hud }
})
$script:Ticks = 0
$script:Timer.Start()

[System.Windows.Forms.Application]::Run($script:Form)

$script:Timer.Stop()
Write-HudLog 'hud closed'
try { Remove-Item -LiteralPath $script:HudPidFile -Force -ErrorAction SilentlyContinue } catch { }
