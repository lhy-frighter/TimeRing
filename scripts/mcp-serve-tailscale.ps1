#requires -Version 5.1
<#
.SYNOPSIS
  TimeRing MCP 跨设备接入：用 Tailscale Serve 把本机回环端口映射成私网 HTTPS。

.DESCRIPTION
  应用只监听 127.0.0.1（这是刻意的）。iPad 上的 Minis 要连，必须有一段经认证加密的通道：
  Tailscale Serve 把 127.0.0.1:<Port> 映射成 https://<设备名>.<tailnet>.ts.net/timering/mcp，流量走 WireGuard。

  归属规则（只管理确认属于 TimeRing 的映射）：
    - TimeRing 的挂载点固定是 /timering（Serve 转发到后端时会剥掉这个前缀，应用仍然看到 /mcp）。
    - 只有「路径是 /timering 且目标是指向本机回环的 http://127.0.0.1:<port>」才算我们的映射。
    - 其它路径、其它目标的映射一律视为别人的服务：不关闭、不修改，只在输出里列出来。
    - 如果 /timering 已经被一个不是回环 http 的目标占用，停止并说明原因，不做任何改动。
    - 不使用 `tailscale serve --https=443 off`（它会连别人的映射一起撤掉）。

  动作（全部幂等、不写仓库文件、不开 Funnel）：
    check   只读：打印节点状态、当前 Serve 映射（标注归属）、与面板端口是否一致
    enable  只建立/更新 /timering → http://127.0.0.1:<Port>
    verify  核对实际 HTTPS 地址、路径与目标端口；不一致就停止，不发送认证请求
    stop    只撤掉 /timering 这一个映射（不影响别人的服务，也不影响应用自身的共享开关）

  令牌只从 -Token 或 $env:TIMERING_MCP_TOKEN 读，不打印、不落盘。

  本机默认禁止运行脚本，需要显式放开这一次（不要改全局策略）：
    powershell -ExecutionPolicy Bypass -File scripts/mcp-serve-tailscale.ps1 -Action check

.PARAMETER Action
  check | enable | verify | stop

.PARAMETER Port
  应用实际监听的回环端口（以「我的 → 连接 → TimeRing MCP」面板显示的端点为准）。默认 8787。

.PARAMETER Token
  配对令牌。verify 时必须；其余动作可省略。

.PARAMETER CliPath
  指定 tailscale CLI 路径。默认取 $env:TIMERING_TAILSCALE_CLI，再按常见安装位置与 PATH 查找。
  这是给回归脚本用的接缝（测试里用假 CLI），日常不需要传。
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('check', 'enable', 'verify', 'stop')]
  [string]$Action,

  [int]$Port = 8787,

  [string]$Token = '',

  [string]$CliPath = ''
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

# TimeRing 在 Tailscale Serve 上的挂载点。Serve 会把匹配到的前缀从转发路径里剥掉，
# 所以外部地址是 /timering/mcp，应用收到的是 /mcp。
$Script:MountPath = '/timering'

function Write-Step([string]$Text) { Write-Host "== $Text" }
function Write-Note([string]$Text) { Write-Host "   $Text" }
function Write-Warn([string]$Text) { Write-Host "   $Text" -ForegroundColor Yellow }

function Find-TailscaleCli {
  if ($CliPath) { return $CliPath }
  if ($env:TIMERING_TAILSCALE_CLI) { return $env:TIMERING_TAILSCALE_CLI }
  $candidates = @(
    'C:\Program Files\Tailscale\tailscale.exe',
    'C:\Program Files (x86)\Tailscale\tailscale.exe'
  )
  foreach ($c in $candidates) { if (Test-Path -LiteralPath $c) { return $c } }
  $cmd = Get-Command tailscale -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

$cli = Find-TailscaleCli
if (-not $cli) {
  Write-Host '找不到 tailscale.exe。请先安装并登录 Tailscale 客户端（Windows），再重跑。' -ForegroundColor Red
  exit 2
}
Write-Note "CLI: $cli"

function Get-TailscaleStatus {
  $raw = & $cli status --json 2>&1
  if ($LASTEXITCODE -ne 0) { throw "tailscale status 失败：$raw" }
  return ($raw | Out-String | ConvertFrom-Json)
}

function Get-ServeStatus {
  $raw = & $cli serve status --json 2>&1
  if ($LASTEXITCODE -ne 0) { throw "tailscale serve status 失败：$raw" }
  if ([string]::IsNullOrWhiteSpace($raw)) { return $null }
  try { return ($raw | Out-String | ConvertFrom-Json) } catch { return $null }
}

function Get-ServeProxyTargets($Status) {
  # serve status --json 的结构随版本略有差异：Web 是 "host:443" → { Handlers: { "/": { Proxy: "http://127.0.0.1:8787" } } }
  $targets = @()
  if ($null -eq $Status) { return $targets }
  $webProp = $Status.PSObject.Properties['Web']
  if ($null -eq $webProp -or $null -eq $webProp.Value) { return $targets }
  foreach ($hostProp in $webProp.Value.PSObject.Properties) {
    $entry = $hostProp.Value
    $handlersProp = $entry.PSObject.Properties['Handlers']
    if ($null -eq $handlersProp -or $null -eq $handlersProp.Value) { continue }
    foreach ($pathProp in $handlersProp.Value.PSObject.Properties) {
      $handler = $pathProp.Value
      $proxyProp = $handler.PSObject.Properties['Proxy']
      if ($null -eq $proxyProp -or -not $proxyProp.Value) { continue }
      $targets += [pscustomobject]@{
        Host  = $hostProp.Name
        Path  = $pathProp.Name
        Proxy = [string]$proxyProp.Value
      }
    }
  }
  return $targets
}

function Get-HttpsBaseUrl($Status) {
  if ($null -eq $Status) { return $null }
  $webProp = $Status.PSObject.Properties['Web']
  if ($null -eq $webProp -or $null -eq $webProp.Value) { return $null }
  foreach ($hostProp in $webProp.Value.PSObject.Properties) {
    if ($hostProp.Name -match ':443$') { return "https://$($hostProp.Name -replace ':443$', '')" }
  }
  return $null
}

function Test-OwnMountPath([string]$Path) {
  return ($Path.TrimEnd('/') -eq $Script:MountPath)
}

# 回环 http 目标（http://127.0.0.1:<port> 或 http://localhost:<port>）才算可以确认属于 TimeRing 的代理目标。
function Get-LoopbackTarget([string]$Proxy) {
  if ($Proxy -match '^http://(127\.0\.0\.1|localhost):(\d{1,5})/?$') {
    return [pscustomobject]@{ Port = [int]$Matches[2]; Normalized = "http://127.0.0.1:$($Matches[2])" }
  }
  return $null
}

function Split-ServeTargets($Targets) {
  $ours = @()
  $foreign = @()
  $ambiguous = @()
  foreach ($t in $Targets) {
    if (-not (Test-OwnMountPath $t.Path)) { $foreign += $t; continue }
    $loop = Get-LoopbackTarget $t.Proxy
    if ($null -eq $loop) { $ambiguous += $t } else { $ours += [pscustomobject]@{ Host = $t.Host; Path = $t.Path; Proxy = $t.Proxy; Port = $loop.Port } }
  }
  return [pscustomobject]@{ Ours = $ours; Foreign = $foreign; Ambiguous = $ambiguous }
}

$localTarget = "http://127.0.0.1:$Port"

function Show-MappingList($Split) {
  if ($Split.Ours.Count -eq 0) { Write-Note "TimeRing 映射：无（挂载点 $($Script:MountPath) 未配置）" }
  foreach ($t in $Split.Ours) { Write-Note "[TimeRing] $($t.Host)$($t.Path) -> $($t.Proxy)（端口 $($t.Port)）" }
  foreach ($t in $Split.Foreign) { Write-Note "[其他服务 · 未触碰] $($t.Host)$($t.Path) -> $($t.Proxy)" }
  foreach ($t in $Split.Ambiguous) { Write-Warn "[占用 $($Script:MountPath) 但不是本机回环 http · 未确认归属] $($t.Host)$($t.Path) -> $($t.Proxy)" }
}

switch ($Action) {
  'check' {
    Write-Step '节点状态'
    $status = Get-TailscaleStatus
    $dnsName = [string]$status.Self.DNSName
    $tailnet = ''
    $tailnetProp = $status.PSObject.Properties['CurrentTailnet']
    if ($null -ne $tailnetProp -and $null -ne $tailnetProp.Value) { $tailnet = [string]$tailnetProp.Value.MagicDNSSuffix }
    Write-Note "这台电脑：$($status.Self.HostName)  DNS: $dnsName  在线: $([bool]$status.Self.Online)  tailnet: $tailnet"
    if (-not [bool]$status.Self.Online) { Write-Note '节点显示离线：先确认 Tailscale 客户端已登录且连接正常。' }

    Write-Step '当前 Serve 映射'
    $serve = Get-ServeStatus
    $split = Split-ServeTargets @(Get-ServeProxyTargets $serve)
    Show-MappingList $split

    Write-Step '与面板端口比对'
    if ($split.Ambiguous.Count -gt 0) {
      Write-Warn "$($Script:MountPath) 被不是本机回环 http 的目标占用：需要你人工确认后再处理，脚本不会改动它。"
    }
    elseif ($split.Ours.Count -eq 0) {
      Write-Note "还没有 TimeRing 映射：跨设备要先 -Action enable -Port $Port（iPad 现在连不上）。"
    }
    else {
      $match = @($split.Ours | Where-Object { $_.Port -eq $Port }).Count
      if ($match -gt 0) {
        $https = Get-HttpsBaseUrl $serve
        Write-Note "一致：$($Script:MountPath) 指向 $localTarget"
        if ($https) { Write-Note "iPad 侧 URL：$https$($Script:MountPath)/mcp" }
      }
      else {
        Write-Note "不一致：面板端口是 $Port，但 TimeRing 映射指向 $($split.Ours.Proxy -join ', ')。运行 -Action enable -Port $Port 更新（只动 $($Script:MountPath)，不影响其他服务）。"
      }
    }
    exit 0
  }

  'enable' {
    Write-Step "把 $($Script:MountPath) 映射到 $localTarget"
    $status = Get-TailscaleStatus
    if (-not [bool]$status.Self.Online) { Write-Host '节点离线，先修好 Tailscale 再 enable。' -ForegroundColor Red; exit 3 }

    $serve = Get-ServeStatus
    $split = Split-ServeTargets @(Get-ServeProxyTargets $serve)
    if ($split.Ambiguous.Count -gt 0) {
      Write-Host "停止：$($Script:MountPath) 已被不是本机回环 http 的目标占用（$($split.Ambiguous.Proxy -join ', ')）。" -ForegroundColor Red
      Write-Host '它无法确认属于 TimeRing，脚本不会覆盖或撤掉它。请先在 Tailscale 管理端/CLI 里人工确认这条映射。' -ForegroundColor Red
      exit 4
    }
    if ($split.Foreign.Count -gt 0) {
      Write-Note "发现其他服务的映射（$($split.Foreign.Proxy -join ', ')），它们不在 $($Script:MountPath) 下，不会被改动。"
    }

    $existing = @($split.Ours | Where-Object { $_.Port -eq $Port })
    if ($existing.Count -gt 0) {
      Write-Note "已经指向 $localTarget，无需改动。"
    }
    else {
      if ($split.Ours.Count -gt 0) {
        Write-Note "TimeRing 映射当前指向 $($split.Ours.Proxy -join ', ')（端口变了），只撤掉 $($Script:MountPath) 这一条再重建。"
        & $cli serve --https=443 --set-path=$($Script:MountPath) off | Out-Null
        if ($LASTEXITCODE -ne 0) { Write-Host "撤掉旧 $($Script:MountPath) 映射失败。" -ForegroundColor Red; exit 5 }
      }
      & $cli serve --bg --https=443 --set-path=$($Script:MountPath) $localTarget
      if ($LASTEXITCODE -ne 0) { Write-Host 'tailscale serve 失败（可能需要以同一用户登录，或本机策略不允许修改 Serve 配置）。' -ForegroundColor Red; exit 5 }
    }

    $serve = Get-ServeStatus
    $after = Split-ServeTargets @(Get-ServeProxyTargets $serve)
    $https = Get-HttpsBaseUrl $serve
    Write-Step '结果'
    Show-MappingList $after
    if ($https) {
      Write-Note "iPad（Minis）里填：$https$($Script:MountPath)/mcp"
      Write-Note 'Header：Authorization: Bearer <在面板拿到的令牌>'
      Write-Note '先跑 -Action verify，确认真的能拿到工具结果再填进 Minis。'
    }
    else {
      Write-Note '没读到 https 地址：确认 tailnet 已启用 MagicDNS + HTTPS 证书。'
    }
    exit 0
  }

  'verify' {
    if (-not $Token) { $Token = $env:TIMERING_MCP_TOKEN }
    if (-not $Token) { Write-Host '缺少令牌：用 -Token 或 TIMERING_MCP_TOKEN。' -ForegroundColor Red; exit 5 }

    $serve = Get-ServeStatus
    $split = Split-ServeTargets @(Get-ServeProxyTargets $serve)
    if ($split.Ambiguous.Count -gt 0) {
      Write-Host "停止：$($Script:MountPath) 的映射不是本机回环 http（$($split.Ambiguous.Proxy -join ', ')），不发送认证请求。" -ForegroundColor Red
      exit 6
    }
    $ours = @($split.Ours)
    if ($ours.Count -eq 0) { Write-Host "还没有 $($Script:MountPath) 映射，先 -Action enable。" -ForegroundColor Red; exit 6 }
    $wrongPort = @($ours | Where-Object { $_.Port -ne $Port })
    if ($wrongPort.Count -gt 0) {
      Write-Host "映射目标不一致：$($Script:MountPath) 指向 $($wrongPort.Proxy -join ', ')，而面板端口是 $Port。先按面板端口重新 enable；不发送认证请求。" -ForegroundColor Red
      exit 6
    }
    $https = Get-HttpsBaseUrl $serve
    if (-not $https) { Write-Host '没有 https://<host>:443 的映射地址。' -ForegroundColor Red; exit 6 }
    $host443 = @($ours | Where-Object { $_.Host -match ':443$' -and $_.Path.TrimEnd('/') -eq $Script:MountPath })
    if ($host443.Count -eq 0) { Write-Host '没有找到位于 /timering、443 端口上的 TimeRing 映射。' -ForegroundColor Red; exit 6 }

    $url = "$https$($Script:MountPath)/mcp"
    Write-Step "用 MCP 协议客户端打 $url（目标 $localTarget）"
    $probe = Join-Path $PSScriptRoot 'mcp-client-probe.cjs'
    if (-not (Test-Path -LiteralPath $probe)) { Write-Host "缺少 $probe（协议客户端探针）。" -ForegroundColor Red; exit 7 }

    $env:TIMERING_MCP_TOKEN = $Token
    try {
      & node $probe --url $url --token-env TIMERING_MCP_TOKEN
      $code = $LASTEXITCODE
    }
    finally {
      Remove-Item Env:TIMERING_MCP_TOKEN -ErrorAction SilentlyContinue
    }
    if ($code -ne 0) { Write-Host "探针失败（exit $code）。按输出里的 code 判断是 sharing_disabled、desktop_unavailable 还是认证问题。" -ForegroundColor Red; exit 8 }
    Write-Note '握手 + tools/call 成功：这条通道可用。'
    exit 0
  }

  'stop' {
    Write-Step "只撤掉 TimeRing 的 $($Script:MountPath) 映射"
    $serve = Get-ServeStatus
    $split = Split-ServeTargets @(Get-ServeProxyTargets $serve)
    if ($split.Ambiguous.Count -gt 0) {
      Write-Host "停止：$($Script:MountPath) 的映射不是本机回环 http（$($split.Ambiguous.Proxy -join ', ')），无法确认归属，不撤掉它。" -ForegroundColor Red
      exit 6
    }
    if ($split.Ours.Count -eq 0) {
      Write-Note "没有 TimeRing 的 $($Script:MountPath) 映射，无需改动。"
      exit 0
    }
    & $cli serve --https=443 --set-path=$($Script:MountPath) off
    if ($LASTEXITCODE -ne 0) { Write-Host "撤掉 $($Script:MountPath) 失败。" -ForegroundColor Red; exit 9 }
    $after = Split-ServeTargets @(Get-ServeProxyTargets (Get-ServeStatus))
    if ($after.Ours.Count -eq 0) { Write-Note '已撤掉 TimeRing 映射。' } else { Write-Note '仍有 TimeRing 映射残留，检查 tailscale serve status。' }
    if ($after.Foreign.Count -gt 0) { Write-Note "其他服务的映射保持原样：$($after.Foreign.Proxy -join ', ')" }
    Write-Note '注意：这只撤掉跨设备通道；应用里的共享开关需要你在面板里单独暂停或撤销。'
    exit 0
  }
}
