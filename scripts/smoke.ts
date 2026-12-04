/**
 * 手动冒烟：真跑一次常驻采集器与抓屏 OCR，确认 PowerShell 桥在这台机器上通。
 * 不参与单测与 typecheck，用 `node scripts/smoke.ts` 手动执行。
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ForegroundWatcher, type ForegroundSample } from '../src/foreground-watcher.ts';
import { sanitizeScreenText } from '../src/redact.ts';
import { peekScreen } from '../src/screen-peek.ts';

const dataDir = mkdtempSync(join(tmpdir(), 'sidekick-smoke-'));
console.log('dataDir:', dataDir);

const samples: ForegroundSample[] = [];
const watcher = new ForegroundWatcher({
  dataDir,
  intervalMs: 700,
  onSample: (sample) => samples.push(sample),
  onError: (message) => console.log('WATCHER_ERROR:', message),
  log: (level, msg) => console.log(`[${level}]`, msg),
});

watcher.start();
console.log('采集器已启动，收集 4 秒…');
await new Promise((resolve) => setTimeout(resolve, 4000));
watcher.stop();

console.log(`收到 ${samples.length} 条采样`);
console.log('最后一条：', JSON.stringify(samples.at(-1) ?? null));
const peek = await peekScreen({
  dataDir,
  wantOcr: true,
  wantImage: true,
  timeoutMs: 20_000,
  log: (level, msg) => console.log(`[${level}]`, msg),
});

console.log('PEEK:', {
  ok: peek.ok,
  proc: peek.proc,
  title: peek.title,
  size: `${peek.width}x${peek.height}`,
  ocrChars: peek.ocrText.length,
  jpegBytes: Math.round((peek.jpegBase64.length * 3) / 4),
  elapsedMs: peek.elapsedMs,
  error: peek.error ?? null,
});
console.log('--- 清洗后（实际进上下文） ---');
console.log(sanitizeScreenText(peek.ocrText, 800));
