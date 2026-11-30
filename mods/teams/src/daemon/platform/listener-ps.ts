// The redirect listener in Windows PowerShell 5.1, for Windows machines without python3. Same
// contract as LISTENER_PY (src/daemon/listener.ts): it binds 127.0.0.1 and ::1 on the given port
// with System.Net.Sockets.TcpListener (no URL reservation or administrator rights, unlike
// HttpListener), writes `<dir>/ready`, answers only `GET /?…` with the expected state and a code
// or error, prints one JSON object on stdout and exits; it stops on `<dir>/cancel` or the timeout.
//
// Its inputs come from environment variables, never from the script text:
//   AURA_TEAMS_PORT, AURA_TEAMS_STATE, AURA_TEAMS_DIR, AURA_TEAMS_WAIT (seconds)
// Exit 3 with {"error":"port_in_use"} when the port is taken or reserved (Windows keeps ranges of
// dynamic ports for Hyper-V and WinNAT; binding one gives "access denied"): the daemon half then
// tries another port.
import { PS_JSON_STRING, powershellArgs } from "./powershell";
import type { HelperRunner } from "../listener";

export const LISTENER_PS1 = String.raw`
$ErrorActionPreference = 'Stop'
${PS_JSON_STRING}
$port = [int]$env:AURA_TEAMS_PORT
$state = [string]$env:AURA_TEAMS_STATE
$folder = [string]$env:AURA_TEAMS_DIR
$deadline = [DateTime]::UtcNow.AddSeconds([double]$env:AURA_TEAMS_WAIT)
$listeners = New-Object System.Collections.ArrayList
$CRLF = [string][char]13 + [string][char]10

function Finish([string]$json, [int]$code) {
  Out-Text $json
  foreach ($l in $listeners) { try { $l.Stop() } catch { } }
  try { Remove-Item -LiteralPath (Join-Path $folder 'ready') -Force -ErrorAction SilentlyContinue } catch { }
  exit $code
}

function SocketError($err) {
  $ex = $err.Exception
  while ($null -ne $ex -and -not ($ex -is [System.Net.Sockets.SocketException])) { $ex = $ex.InnerException }
  if ($null -eq $ex) { return '' }
  return [string]$ex.SocketErrorCode
}

foreach ($addr in @([System.Net.IPAddress]::Loopback, [System.Net.IPAddress]::IPv6Loopback)) {
  $l = $null
  try {
    $l = New-Object System.Net.Sockets.TcpListener($addr, $port)
    # Windows: no other socket may bind this port while we listen.
    try { $l.ExclusiveAddressUse = $true } catch { }
    $l.Start(16)
    [void]$listeners.Add($l)
  } catch {
    $code = SocketError $_
    if ($code -eq 'AddressAlreadyInUse' -or $code -eq 'AccessDenied') { Finish '{"error":"port_in_use"}' 3 }
    if ($addr.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork) {
      Finish ('{"error":"bind_failed","detail":' + (J ([string]$_.Exception.Message)) + '}') 4
    }
    # No IPv6 loopback here: IPv4 alone will do.
  }
}

[void](New-Item -ItemType Directory -Force -Path $folder)
[System.IO.File]::WriteAllText((Join-Path $folder 'ready'), [string]$port)

$style = 'body{font:16px -apple-system,system-ui,sans-serif;margin:15vh auto;max-width:32em;padding:0 1em;color:#222}h1{font-size:1.3em}'
function Page([string]$title, [string]$text) {
  $t = [System.Net.WebUtility]::HtmlEncode($title)
  return '<!doctype html><meta charset=utf-8><title>' + $t + '</title><style>' + $style + '</style><h1>' + $t + '</h1><p>' + [System.Net.WebUtility]::HtmlEncode($text) + '</p>'
}
function Respond($stream, [string]$status, [string]$body) {
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($body)
  $head = 'HTTP/1.1 ' + $status + $CRLF + 'Content-Type: text/html; charset=utf-8' + $CRLF + 'Content-Length: ' + $bytes.Length + $CRLF + 'Cache-Control: no-store' + $CRLF + 'Referrer-Policy: no-referrer' + $CRLF + 'Connection: close' + $CRLF + $CRLF
  $h = [System.Text.Encoding]::ASCII.GetBytes($head)
  try { $stream.Write($h, 0, $h.Length); $stream.Write($bytes, 0, $bytes.Length); $stream.Flush() } catch { }
}
function Decode([string]$s) { return [System.Uri]::UnescapeDataString($s.Replace('+', ' ')) }

# The request's query as a hashtable when it is the sign-in's answer; $null after answering
# anything else.
function Handle($stream, [string]$text) {
  $line = $text
  $cut = $text.IndexOf($CRLF)
  if ($cut -ge 0) { $line = $text.Substring(0, $cut) }
  $parts = $line.Split(' ')
  if ($parts.Length -lt 2 -or $parts[0] -ne 'GET') {
    Respond $stream '405 Method Not Allowed' (Page 'Not here' "Aura's sign-in helper only answers the sign-in.")
    return $null
  }
  $target = $parts[1]
  $q = ''
  $path = $target
  $i = $target.IndexOf('?')
  if ($i -ge 0) { $path = $target.Substring(0, $i); $q = $target.Substring($i + 1) }
  $query = @{}
  foreach ($pair in $q.Split('&')) {
    if ($pair -eq '') { continue }
    $kv = $pair.Split(@('='), 2, [System.StringSplitOptions]::None)
    $k = Decode $kv[0]
    $v = ''
    if ($kv.Length -gt 1) { $v = Decode $kv[1] }
    if (-not $query.ContainsKey($k)) { $query[$k] = $v }
  }
  if ($path -ne '/' -or -not ($query.ContainsKey('code') -or $query.ContainsKey('error'))) {
    Respond $stream '404 Not Found' (Page 'Not here' "Aura's sign-in helper only answers the sign-in.")
    return $null
  }
  if ($query['state'] -ne $state) {
    Respond $stream '400 Bad Request' (Page "This is not Aura's current sign-in" "Start the sign-in again in Aura's Teams section.")
    return $null
  }
  if ($query.ContainsKey('error')) {
    $why = $query['error_description']
    if (-not $why) { $why = $query['error'] }
    Respond $stream '200 OK' (Page 'Sign-in did not finish' $why)
  } else {
    Respond $stream '200 OK' (Page 'Back to Aura' ('Back to Aura to finish signing in ' + [string][char]0x2014 + ' you can close this tab.'))
  }
  return $query
}

$clients = New-Object System.Collections.ArrayList
$cancel = Join-Path $folder 'cancel'
while ($true) {
  $now = [DateTime]::UtcNow
  if ($now -ge $deadline) { Finish '{"error":"timeout"}' 0 }
  if (Test-Path -LiteralPath $cancel) { Finish '{"error":"cancelled"}' 0 }
  $busy = $false
  foreach ($l in $listeners) {
    while ($l.Pending()) {
      $c = $l.AcceptTcpClient()
      [void]$clients.Add(@{ c = $c; s = $c.GetStream(); buf = (New-Object System.IO.MemoryStream); at = $now })
      $busy = $true
    }
  }
  foreach ($e in @($clients)) {
    $result = $null
    $done = $false
    try {
      if ($e.c.Available -gt 0) {
        $busy = $true
        $bytes = New-Object byte[] 8192
        $n = $e.s.Read($bytes, 0, 8192)
        if ($n -le 0) { $done = $true }
        else {
          $e.buf.Write($bytes, 0, $n)
          $text = [System.Text.Encoding]::GetEncoding(28591).GetString($e.buf.ToArray())
          if ($text.Contains($CRLF + $CRLF) -or $e.buf.Length -gt 65536) {
            $done = $true
            try { $result = Handle $e.s $text }
            catch {
              # A request it cannot parse: 400, and keep listening.
              $result = $null
              Respond $e.s '400 Bad Request' (Page 'Bad request' "Aura's sign-in helper could not read that request.")
            }
          }
        }
      } elseif (($now - $e.at).TotalSeconds -gt 60) { $done = $true }
    } catch { $done = $true }
    if ($done) {
      [void]$clients.Remove($e)
      try { $e.c.Close() } catch { }
    }
    if ($null -ne $result) {
      $keep = @()
      foreach ($k in @('code', 'state', 'error', 'error_description')) {
        if ($result.ContainsKey($k)) { $keep += ((J $k) + ':' + (J ([string]$result[$k]))) }
      }
      Finish ('{"ok":true,"query":{' + ($keep -join ',') + '}}') 0
    }
  }
  if (-not $busy) { Start-Sleep -Milliseconds 50 }
}
`;

/** The PowerShell listener as a runner for startListener. */
export function powershellListener(bin = "powershell"): HelperRunner {
  return {
    name: "PowerShell",
    // Windows PowerShell can take seconds to start on a cold machine.
    readyTimeoutMs: 30_000,
    command: (port, state, dir, waitSeconds) => ({
      bin,
      args: powershellArgs(LISTENER_PS1),
      env: { AURA_TEAMS_PORT: String(port), AURA_TEAMS_STATE: state, AURA_TEAMS_DIR: dir, AURA_TEAMS_WAIT: String(waitSeconds) },
    }),
  };
}
