import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** 一次前台窗口采样。 */
export interface ForegroundSample {
  pid: number;
  /** 进程名，如 `Code`、`Antigravity`、`WindowsTerminal`。 */
  proc: string;
  /** 窗口标题原文（未脱敏，脱敏在使用处做）。 */
  title: string;
  width: number;
  height: number;
}

const SAMPLE_PREFIX = 'SIDEKICK_SAMPLE:';
const DEFAULT_INTERVAL_MS = 2000;
const MAX_RESTARTS = 3;
const RESTART_DELAY_MS = 5000;
const MAX_BUFFER = 64 * 1024;

/**
 * 常驻采集脚本。`Add-Type` 编译 user32 签名要 300–500ms，
 * 所以只启动一次、内部循环输出，不每秒 spawn。
 */
function buildWatcherScript(intervalMs: number): string {
  return `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -Namespace SkW -Name Native -MemberDefinition @'
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder text, int count);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
[DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
public struct RECT { public int Left, Top, Right, Bottom; }
'@

$interval = ${intervalMs}
while ($true) {
  try {
    $h = [SkW.Native]::GetForegroundWindow()
    if ($h -ne [IntPtr]::Zero) {
      $len = [SkW.Native]::GetWindowTextLength($h)
      $sb = New-Object System.Text.StringBuilder ([Math]::Max(2, $len + 2))
      $null = [SkW.Native]::GetWindowText($h, $sb, $sb.Capacity)
      $wpid = 0
      $null = [SkW.Native]::GetWindowThreadProcessId($h, [ref]$wpid)
      $proc = ''
      try { $proc = [string](Get-Process -Id $wpid -ErrorAction Stop).ProcessName } catch { $proc = '' }
      $rect = New-Object SkW.Native+RECT
      $null = [SkW.Native]::GetWindowRect($h, [ref]$rect)
      $obj = [ordered]@{
        pid = [int]$wpid
        proc = $proc
        title = [string]$sb.ToString()
        width = [int]($rect.Right - $rect.Left)
        height = [int]($rect.Bottom - $rect.Top)
      }
      $json = $obj | ConvertTo-Json -Compress
      [Console]::WriteLine('${SAMPLE_PREFIX}' + $json)
      [Console]::Out.Flush()
    }
  } catch {
    [Console]::Error.WriteLine($_.Exception.Message)
  }
  Start-Sleep -Milliseconds $interval
}
`;
}

export type SpawnLike = (
  command: string,
  args: readonly string[],
  options: Record<string, unknown>,
) => ChildProcess;

export interface ForegroundWatcherOptions {
  /** 脚本落地目录，一般是 World 自己的 dataDir 子目录。 */
  dataDir: string;
  intervalMs?: number;
  onSample: (sample: ForegroundSample) => void;
  onError?: (message: string) => void;
  log?: (level: 'info' | 'warn', msg: string) => void;
  /** 测试注入；缺省用 node:child_process 的 spawn。 */
  spawnImpl?: SpawnLike;
}

/** 解析一行采样；字段不合格时返回 null。 */
export function parseSampleLine(line: string): ForegroundSample | null {
  const at = line.indexOf(SAMPLE_PREFIX);
  if (at < 0) return null;
  try {
    const raw = JSON.parse(line.slice(at + SAMPLE_PREFIX.length)) as Record<string, unknown>;
    const pid = Number(raw.pid);
    return {
      pid: Number.isFinite(pid) ? pid : 0,
      proc: String(raw.proc ?? ''),
      title: String(raw.title ?? ''),
      width: Number(raw.width) || 0,
      height: Number(raw.height) || 0,
    };
  } catch {
    return null;
  }
}

/**
 * 前台窗口常驻采集器：单进程、按行输出 JSON、意外退出有限次重启。
 * `stop()` 之后进程一定被终止，不留孤儿 powershell.exe。
 */
export class ForegroundWatcher {
  private readonly opts: ForegroundWatcherOptions;
  private readonly intervalMs: number;
  private child: ChildProcess | null = null;
  private buffer = '';
  private stopped = false;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private restartCount = 0;
  private scriptPath = '';

  constructor(opts: ForegroundWatcherOptions) {
    this.opts = opts;
    this.intervalMs = Math.max(500, Math.floor(opts.intervalMs ?? DEFAULT_INTERVAL_MS));
  }

  get running(): boolean {
    return this.child !== null;
  }

  start(): void {
    if (this.child || this.stopped) return;
    try {
      this.ensureScript();
    } catch (err) {
      this.report(err instanceof Error ? err.message : String(err));
      return;
    }

    const spawnImpl = this.opts.spawnImpl ?? (spawn as unknown as SpawnLike);
    try {
      const child = spawnImpl(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-File', this.scriptPath],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      this.child = child;
      this.buffer = '';

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => this.consume(chunk));
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        const msg = String(chunk).trim();
        if (msg) this.opts.log?.('warn', `前台采集器 stderr: ${msg.slice(0, 200)}`);
      });
      child.on('error', (err) => this.report(err.message));
      child.on('exit', (code) => this.handleExit(code));
    } catch (err) {
      this.report(err instanceof Error ? err.message : String(err));
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const child = this.child;
    this.child = null;
    this.buffer = '';
    if (child) {
      try {
        child.kill();
      } catch {
        /* 已经退出 */
      }
    }
  }

  private ensureScript(): void {
    mkdirSync(this.opts.dataDir, { recursive: true });
    this.scriptPath = join(this.opts.dataDir, 'foreground-watcher.ps1');
    writeFileSync(this.scriptPath, buildWatcherScript(this.intervalMs), 'utf8');
  }

  private consume(chunk: string): void {
    this.buffer += chunk;
    let idx = this.buffer.indexOf('\n');
    while (idx >= 0) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, '');
      this.buffer = this.buffer.slice(idx + 1);
      if (line.includes(SAMPLE_PREFIX)) {
        const sample = parseSampleLine(line);
        if (sample) {
          this.restartCount = 0;
          try {
            this.opts.onSample(sample);
          } catch (err) {
            this.opts.log?.('warn', `采样处理失败: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
      idx = this.buffer.indexOf('\n');
    }
    if (this.buffer.length > MAX_BUFFER) this.buffer = '';
  }

  private handleExit(code: number | null): void {
    this.child = null;
    if (this.stopped) return;

    if (this.restartCount >= MAX_RESTARTS) {
      this.report(`前台采集器连续退出 ${this.restartCount} 次（最后退出码 ${code ?? '未知'}），不再重启。`);
      return;
    }
    this.restartCount += 1;
    this.opts.log?.('warn', `前台采集器退出（码 ${code ?? '未知'}），${RESTART_DELAY_MS}ms 后第 ${this.restartCount} 次重启`);
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (!this.stopped) this.start();
    }, RESTART_DELAY_MS);
    this.restartTimer.unref?.();
  }

  private report(message: string): void {
    this.opts.onError?.(message);
    this.opts.log?.('warn', `前台采集器: ${message}`);
  }
}
