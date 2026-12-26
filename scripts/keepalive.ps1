param(
    [ValidateSet('Start','Watch','Status','Stop','Shutdown')]
    [string]$Action = 'Start'
)
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
. (Join-Path $projectRoot 'config\local.ps1')
$port = [int]$env:QQ_MCP_HTTP_PORT
if ($port -lt 1 -or $port -gt 65535) { throw 'Set QQ_MCP_HTTP_PORT in config/local.ps1.' }
$serviceScript = Join-Path $PSScriptRoot 'start-http.ps1'
if ($env:QQ_SERVICE_SCRIPT) { $serviceScript = $env:QQ_SERVICE_SCRIPT }
$serverFile = Join-Path $projectRoot 'server.mjs'
$tunnelScript = $env:QQ_TUNNEL_SCRIPT
$profileName = $env:QQ_TUNNEL_PROFILE
$tunnelPort = [int]$env:QQ_TUNNEL_HEALTH_PORT
if ($tunnelScript) {
    if ($profileName -notmatch '^[a-zA-Z0-9_-]+$' -or $tunnelPort -lt 1 -or $tunnelPort -gt 65535) { throw 'Check QQ_TUNNEL_PROFILE and QQ_TUNNEL_HEALTH_PORT.' }
    if ($Action -in @('Start','Watch') -and -not (Test-Path -LiteralPath $tunnelScript -PathType Leaf)) { throw 'Missing tunnel launcher.' }
}
$logFile = Join-Path $env:QQ_MCP_DATA_DIR 'keepalive.log'
$prefix = "Local\QQ-MCP-Watch-$port"
$mutex = New-Object Threading.Mutex($false, $prefix)
$stopEvent = New-Object Threading.EventWaitHandle($false, [Threading.EventResetMode]::ManualReset, "$prefix-Stop")
function Start-LocalScript([string]$file,[string]$options='') {
    $arguments = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $file + '" ' + $options
    Start-Process -FilePath 'powershell.exe' -ArgumentList $arguments -WorkingDirectory (Split-Path -Parent $file) -WindowStyle Hidden
}
function Test-LocalPort([int]$number) {
    $client = New-Object Net.Sockets.TcpClient
    try { return ($client.ConnectAsync('127.0.0.1',$number).Wait(700) -and $client.Connected) }
    catch { return $false }
    finally { $client.Dispose() }
}
function Test-QQOnline {
    try {
        $cfg = Get-Content -LiteralPath $env:QQ_ONEBOT_CONFIG -Raw -Encoding UTF8 | ConvertFrom-Json
        $ep = $cfg.networks.httpServers | Where-Object { $_.enabled -and $_.name -eq 'qq-mcp-local' }
        if ($ep.host -notin @('127.0.0.1','localhost') -or !$ep.accessToken) { return $false }
        $base = 'http://127.0.0.1:' + [int]$ep.port + ([string]$ep.path).TrimEnd('/')
        $argsHttp = @{ Method='Post'; Body='{}'; ContentType='application/json'; TimeoutSec=3; MaximumRedirection=0; Headers=@{Authorization=('Bearer '+$ep.accessToken)} }
        $me = Invoke-RestMethod -Uri "$base/get_login_info" @argsHttp
        if ($me.status -ne 'ok' -or [string]$me.data.user_id -ne $env:QQ_EXPECTED_ACCOUNT) { return $false }
        $state = Invoke-RestMethod -Uri "$base/get_status" @argsHttp
        return ($state.status -eq 'ok' -and $state.data.online -eq $true)
    } catch { return $false }
}
function Test-McpReady {
    try {
        $auth = [IO.File]::ReadAllText($env:QQ_MCP_AUTH_FILE).Trim()
        $answer = Invoke-RestMethod -Uri "http://127.0.0.1:$port/health" -Headers @{Authorization=$auth} -TimeoutSec 3 -MaximumRedirection 0
        return ($answer.ready -eq $true -and $answer.transport -eq 'stateless-streamable-http')
    } catch { return $false }
}
function Test-TunnelReady {
    if (!$tunnelScript) { return $true }
    try {
        $result = Invoke-RestMethod -Uri "http://127.0.0.1:$tunnelPort/readyz" -TimeoutSec 3 -MaximumRedirection 0
        return ([string]$result).Trim() -eq 'ready'
    } catch { return $false }
}
function Get-ManagedProcess([string]$kind) {
    if ($kind -eq 'mcp') {
        $pattern = '(?:^|\s)"?' + [regex]::Escape($serverFile) + '"?(?:\s|$)'
        Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.ExecutablePath -eq $env:QQ_MCP_NODE -and $_.CommandLine -match $pattern }
    } elseif ($tunnelScript) {
        $pattern = '(?:^|\s)--profile(?:\s+|=)"?' + [regex]::Escape($profileName) + '"?(?:\s|$)'
        Get-CimInstance Win32_Process -Filter "Name='tunnel-client.exe'" | Where-Object { $_.CommandLine -match $pattern -and $_.CommandLine -match '\srun\s' }
    }
}
function Write-WatchLog([string]$eventName) {
    try {
        if ((Test-Path -LiteralPath $logFile) -and (Get-Item -LiteralPath $logFile).Length -gt 512KB) {
            Copy-Item -LiteralPath $logFile -Destination ($logFile+'.1') -Force
            Clear-Content -LiteralPath $logFile
        }
        Add-Content -LiteralPath $logFile -Value ((Get-Date -Format o)+' '+$eventName) -Encoding UTF8
    } catch {}
}
function Test-WatchLock {
    try { return $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { return $true }
}
$locked = Test-WatchLock
try {
    if ($Action -eq 'Status') {
        [pscustomobject]@{watching=(!$locked); online=(Test-QQOnline); mcp_ready=(Test-McpReady); tunnel_managed=[bool]$tunnelScript; tunnel_ready=($tunnelScript -and (Test-TunnelReady))} | ConvertTo-Json
        return
    }
    if ($Action -in @('Stop','Shutdown')) {
        if (!$locked) {
            [void]$stopEvent.Set()
            try { $locked=$mutex.WaitOne(20000) } catch [Threading.AbandonedMutexException] { $locked=$true }
            if (!$locked) { throw 'Watcher has not exited yet.' }
        }
        if ($Action -eq 'Shutdown') {
            foreach ($kind in @('tunnel','mcp')) {
                foreach ($item in (Get-ManagedProcess $kind)) {
                    $process = Get-Process -Id $item.ProcessId -ErrorAction SilentlyContinue
                    if ($process -and $process.Path -eq $item.ExecutablePath -and [Math]::Abs(($process.StartTime-$item.CreationDate).TotalSeconds) -lt 1) {
                        Stop-Process -InputObject $process
                    }
                }
            }
        }
        Write-WatchLog $Action
        return
    }
    if (!$locked) { return }
    if ($Action -eq 'Start') {
        $mutex.ReleaseMutex()
        $locked=$false
        Start-LocalScript $PSCommandPath '-Action Watch'
        for ($i=0;$i -lt 40;$i++) {
            Start-Sleep -Milliseconds 200
            if (!(Test-WatchLock)) { return }
            $mutex.ReleaseMutex()
        }
        throw 'Watcher failed to start.'
    }
    [void]$stopEvent.Reset()
    Write-WatchLog 'watching'
    $previous=''
    $delay=15
    $nextAttempt=@{mcp=0;tunnel=0}
    $backoff=@{mcp=15;tunnel=15}
    while (!$stopEvent.WaitOne(0)) {
        try {
            $now=[DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
            $missing=$null
            $delay=15
            if (!(Test-McpReady)) {
                $missing='mcp'
            } else {
                $backoff.mcp=15
                $nextAttempt.mcp=0
                if ($tunnelScript -and !(Test-TunnelReady)) { $missing='tunnel' }
            }
            $missingPort = if ($missing -eq 'mcp') { $port } else { $tunnelPort }
            if (!$missing) {
                $state='ready'
                $backoff.tunnel=15
                $nextAttempt.tunnel=0
            } elseif ($now -lt $nextAttempt[$missing]) {
                $state="backoff_$missing"
            } elseif ((Test-LocalPort $missingPort) -or (Get-ManagedProcess $missing)) {
                # An occupied port or a live reconnecting client must not cause duplicate launches.
                $state="unready_$missing"
            } elseif (!(Test-QQOnline)) {
                $state='waiting_for_qq'
            } elseif ($missing -eq 'tunnel' -and $env:QQ_PROXY_PORT -and !(Test-LocalPort ([int]$env:QQ_PROXY_PORT))) {
                $state='waiting_for_proxy'
            } else {
                $state="starting_$missing"
                $nextAttempt[$missing]=$now+$backoff[$missing]
                $backoff[$missing]=[Math]::Min(300,[int]$backoff[$missing]*2)
                if ($stopEvent.WaitOne(0)) { break }
                if ($missing -eq 'mcp') { Start-LocalScript $serviceScript } else { Start-LocalScript $tunnelScript }
                $delay=3
            }
        } catch { $state='check_failed' }
        if ($state -ne $previous) { Write-WatchLog $state; $previous=$state }
        if ($stopEvent.WaitOne($delay*1000)) { break }
    }
} finally {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
    $stopEvent.Dispose()
}
