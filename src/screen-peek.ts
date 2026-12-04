import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SpawnLike } from './foreground-watcher.ts';

const PEEK_PREFIX = 'SIDEKICK_PEEK:';
const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_MAX_WIDTH = 1280;
const DEFAULT_JPEG_QUALITY = 65;
const MAX_BUFFER = 8 * 1024 * 1024;

export interface PeekResult {
  ok: boolean;
  proc: string;
  title: string;
  width: number;
  height: number;
  /** 已识别出的原始文字（未脱敏，调用方负责 sanitize）。 */
  ocrText: string;
  /** base64 编码的 JPEG；未要求截图时为空串。 */
  jpegBase64: string;
  elapsedMs: number;
  error?: string;
}

export interface PeekOptions {
  dataDir: string;
  /** 是否在同一趟里做离线识字。 */
  wantOcr: boolean;
  /** 是否返回 JPEG。 */
  wantImage: boolean;
  timeoutMs?: number;
  maxWidth?: number;
  jpegQuality?: number;
  spawnImpl?: SpawnLike;
  log?: (level: 'info' | 'warn', msg: string) => void;
}

/**
 * 抓当前前台窗口并（可选）离线识字。
 *
 * 实测本机全流程约 0.7 秒；冷启动要额外承担 PowerShell 启动与 Add-Type 编译，
 * 所以默认超时给到 12 秒而不是贴着实测值。
 */
function buildPeekScript(wantOcr: boolean, wantImage: boolean, maxWidth: number, jpegQuality: number): string {
  return `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing

Add-Type -Namespace SkP -Name Native -MemberDefinition @'
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder text, int count);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
[DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
public struct RECT { public int Left, Top, Right, Bottom; }
'@

function Emit([hashtable]$o) {
  [Console]::WriteLine('${PEEK_PREFIX}' + ($o | ConvertTo-Json -Compress -Depth 4))
  [Console]::Out.Flush()
}

$wantOcr = $(${wantOcr ? '$true' : '$false'})
$wantImage = $(${wantImage ? '$true' : '$false'})
$maxWidth = ${maxWidth}
$jpegQuality = ${jpegQuality}

$h = [SkP.Native]::GetForegroundWindow()
if ($h -eq [IntPtr]::Zero) { Emit @{ ok = $false; error = 'no foreground window' }; exit 0 }

$len = [SkP.Native]::GetWindowTextLength($h)
$sb = New-Object System.Text.StringBuilder ([Math]::Max(2, $len + 2))
$null = [SkP.Native]::GetWindowText($h, $sb, $sb.Capacity)
$title = [string]$sb.ToString()

$wpid = 0
$null = [SkP.Native]::GetWindowThreadProcessId($h, [ref]$wpid)
$proc = ''
try { $proc = [string](Get-Process -Id $wpid -ErrorAction Stop).ProcessName } catch { $proc = '' }

$rect = New-Object SkP.Native+RECT
$null = [SkP.Native]::GetWindowRect($h, [ref]$rect)
$w = $rect.Right - $rect.Left
$hh = $rect.Bottom - $rect.Top
if ($w -le 0 -or $hh -le 0) {
  Emit @{ ok = $false; error = 'empty window rect'; proc = $proc; title = $title }
  exit 0
}

$tmpPng = Join-Path $env:TEMP ('sidekick-peek-' + [Guid]::NewGuid().ToString('N') + '.png')

try {
  # 先用窗口原尺寸截一张；JPEG 与 OCR 各自拿去做缩放，不要共用一张缩略图
  $bmp = New-Object System.Drawing.Bitmap $w, $hh
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($rect.Left, $rect.Top, 0, 0, $bmp.Size)
  $g.Dispose()

  $jpegB64 = ''
  if ($wantImage) {
    $scale = [Math]::Min(1.0, $maxWidth / [Math]::Max(1, $w))
    $tw = [int][Math]::Max(1, [Math]::Round($w * $scale))
    $th = [int][Math]::Max(1, [Math]::Round($hh * $scale))
    $thumb = New-Object System.Drawing.Bitmap $tw, $th
    $gt = [System.Drawing.Graphics]::FromImage($thumb)
    $gt.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $gt.DrawImage($bmp, 0, 0, $tw, $th)
    $gt.Dispose()

    $ms = New-Object System.IO.MemoryStream
    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
    if ($null -ne $codec) {
      $ep = New-Object System.Drawing.Imaging.EncoderParameters 1
      $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality, [long]$jpegQuality)
      $thumb.Save($ms, $codec, $ep)
      $jpegB64 = [Convert]::ToBase64String($ms.ToArray())
    }
    $ms.Dispose()
    $thumb.Dispose()
  }

  $ocrText = ''
  if ($wantOcr) {
    # 小字不放大几乎认不出中文；宽屏本身已经够大就不放
    $ocrScale = 1.0
    if ($w -le 1280) { $ocrScale = 2.0 } elseif ($w -le 1920) { $ocrScale = 1.5 }
    if ($ocrScale -gt 1.0) {
      $ocw = [int][Math]::Round($w * $ocrScale)
      $och = [int][Math]::Round($hh * $ocrScale)
      $big = New-Object System.Drawing.Bitmap $ocw, $och
      $gb = [System.Drawing.Graphics]::FromImage($big)
      $gb.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $gb.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
      $gb.DrawImage($bmp, 0, 0, $ocw, $och)
      $gb.Dispose()
      $big.Save($tmpPng, [System.Drawing.Imaging.ImageFormat]::Png)
      $big.Dispose()
    } else {
      $bmp.Save($tmpPng, [System.Drawing.Imaging.ImageFormat]::Png)
    }

    try {
      $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
      $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime]
      $null = [Windows.Storage.StorageFile, Windows.Foundation, ContentType = WindowsRuntime]
      Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null
      $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
      if ($null -ne $engine) {
        $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
          $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
        })[0]
        function Await-Op($op, $resultType) {
          $task = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($op))
          $task.Wait(15000) | Out-Null
          return $task.Result
        }
        $sfile = Await-Op ([Windows.Storage.StorageFile]::GetFileFromPathAsync($tmpPng)) ([Windows.Storage.StorageFile])
        $stream = Await-Op ($sfile.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
        $decoder = Await-Op ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
        $sbitmap = Await-Op ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
        $ocr = Await-Op ($engine.RecognizeAsync($sbitmap)) ([Windows.Media.Ocr.OcrResult])
        $ocrText = ($ocr.Lines | ForEach-Object { $_.Text }) -join [char]10
        $stream.Dispose()
      }
    } catch {
      $ocrText = ''
    }
  }
  $bmp.Dispose()

  Emit @{ ok = $true; width = $w; height = $hh; proc = $proc; title = $title; ocrText = $ocrText; jpegBase64 = $jpegB64 }
} catch {
  Emit @{ ok = $false; error = $_.Exception.Message; proc = $proc; title = $title }
} finally {
  if (Test-Path $tmpPng) { Remove-Item $tmpPng -Force -ErrorAction SilentlyContinue }
}
`;
}

/** 解析一行结果；找不到前缀或 JSON 坏掉时返回 null。 */
export function parsePeekLine(line: string): PeekResult | null {
  const at = line.indexOf(PEEK_PREFIX);
  if (at < 0) return null;
  try {
    const raw = JSON.parse(line.slice(at + PEEK_PREFIX.length)) as Record<string, unknown>;
    return {
      ok: raw.ok === true,
      proc: String(raw.proc ?? ''),
      title: String(raw.title ?? ''),
      width: Number(raw.width) || 0,
      height: Number(raw.height) || 0,
      ocrText: String(raw.ocrText ?? ''),
      jpegBase64: String(raw.jpegBase64 ?? ''),
      elapsedMs: 0,
      ...(raw.error ? { error: String(raw.error) } : {}),
    };
  } catch {
    return null;
  }
}

/** 抓一次当前前台窗口。永远 resolve，失败通过 `ok: false` 表达。 */
export async function peekScreen(opts: PeekOptions): Promise<PeekResult> {
  const startedAt = Date.now();
  const timeoutMs = Math.max(1000, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const scriptPath = join(
    opts.dataDir,
    `screen-peek-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.ps1`,
  );

  const base: PeekResult = {
    ok: false,
    proc: '',
    title: '',
    width: 0,
    height: 0,
    ocrText: '',
    jpegBase64: '',
    elapsedMs: 0,
  };

  try {
    mkdirSync(opts.dataDir, { recursive: true });
    writeFileSync(
      scriptPath,
      buildPeekScript(
        opts.wantOcr,
        opts.wantImage,
        Math.max(200, Math.floor(opts.maxWidth ?? DEFAULT_MAX_WIDTH)),
        Math.max(30, Math.floor(opts.jpegQuality ?? DEFAULT_JPEG_QUALITY)),
      ),
      'utf8',
    );
  } catch (err) {
    return { ...base, elapsedMs: Date.now() - startedAt, error: `写入抓屏脚本失败: ${String(err)}` };
  }

  const spawnImpl = opts.spawnImpl ?? (spawn as unknown as SpawnLike);

  return new Promise<PeekResult>((resolve) => {
    let settled = false;
    let buffer = '';
    let child: ChildProcess | null = null;

    const finish = (result: PeekResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        rmSync(scriptPath, { force: true });
      } catch {
        /* 临时文件清理失败不影响结果 */
      }
      resolve({ ...result, elapsedMs: Date.now() - startedAt });
    };

    const timer = setTimeout(() => {
      opts.log?.('warn', `抓屏超时（${timeoutMs}ms），终止子进程`);
      try {
        child?.kill();
      } catch {
        /* 已退出 */
      }
      finish({ ...base, error: `抓屏超时（${timeoutMs}ms）` });
    }, timeoutMs);
    timer.unref?.();

    try {
      child = spawnImpl(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-File', scriptPath],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
      );
    } catch (err) {
      finish({ ...base, error: `启动抓屏进程失败: ${String(err)}` });
      return;
    }

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      buffer += chunk;
      let idx = buffer.indexOf('\n');
      while (idx >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        const parsed = parsePeekLine(line);
        if (parsed) {
          finish(parsed);
          return;
        }
        idx = buffer.indexOf('\n');
      }
      if (buffer.length > MAX_BUFFER) buffer = '';
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      const msg = String(chunk).trim();
      if (msg) opts.log?.('warn', `抓屏 stderr: ${msg.slice(0, 300)}`);
    });
    child.on('error', (err) => finish({ ...base, error: `抓屏进程错误: ${err.message}` }));
    child.on('exit', (code) => {
      if (settled) return;
      const tail = buffer.trim();
      if (tail) {
        const parsed = parsePeekLine(tail);
        if (parsed) {
          finish(parsed);
          return;
        }
      }
      finish({ ...base, error: `抓屏进程退出（码 ${code ?? '未知'}）且没有结果` });
    });
  });
}
