import type { SidekickConfigSection } from './config.ts';
import type { ForegroundSample } from './foreground-watcher.ts';
import { isPrivacyWindow, parsePrivacyKeywords } from './redact.ts';

/** 前台窗口所属场景。 */
export type Scene = 'coding' | 'gaming' | 'other' | 'privacy';

/** 编辑器、终端与引擎；命中即算 coding，优先于游戏判定（Unity 编辑器不该被当成游戏）。 */
const CODING_PROCS: readonly string[] = [
  'code',
  'code - insiders',
  'cursor',
  'antigravity',
  'windsurf',
  'idea64',
  'idea',
  'pycharm64',
  'pycharm',
  'webstorm64',
  'clion64',
  'goland64',
  'rider64',
  'devenv',
  'godot',
  'unity',
  'unrealeditor',
  'windowsterminal',
  'windows terminal',
  'powershell',
  'pwsh',
  'cmd',
  'conhost',
  'mintty',
  'nvim',
  'wezterm',
  'alacritty',
  'hyper',
  'tabby',
  'sublime_text',
  'notepad++',
  'rstudio',
  'matlab',
  'jupyter',
];

/** 明确的游戏进程；不做穷举，只收常见的几个，其余靠用户按需开启。 */
const GAMING_PROCS: readonly string[] = [
  'steam',
  'epicgameslauncher',
  'genshinimpact',
  'yuanshen',
  'starrail',
  'honkai',
  'valorant',
  'cs2',
  'dota2',
  'league of legends',
  'eldenring',
  'minecraft',
  'stardew valley',
  'terraria',
  'rimworld',
];

const BROWSER_PROCS: readonly string[] = [
  'chrome',
  'msedge',
  'firefox',
  'brave',
  'opera',
  'vivaldi',
  'arc',
  'twinkstar',
  '360se',
  'qqbrowser',
];

/** 本地调试页或查报错的浏览器页，算 coding。 */
const DEBUG_TITLE_RE =
  /localhost:\d+|127\.0\.0\.1:\d+|\[::1\]:\d+|stack overflow|github\.com\/[^/]+\/[^/]+\/(issues|pull)|typeerror|referenceerror|syntaxerror|cannot find module|unhandled rejection/i;

/**
 * 报错特征词。
 *
 * 限制在“后面不紧跟小写字母”，才能同时收下驼峰写法（`TypeError`、`ReferenceError`）
 * 又放过 `errors.ts` 这类文件名；前面不设边界，否则驼峰永远进不来。
 */
const ERROR_TITLE_RE =
  /(?:error|exception|failed|failure|panic|crash|traceback)(?![a-z])|err!|未响应|报错|错误|失败/i;

export interface TrackerEvent {
  kind: 'error_detected' | 'stuck_on_task' | 'marathon_coding';
  scene: Scene;
  sample: ForegroundSample;
  /** 该窗口已停留时长（毫秒）。 */
  dwellMs: number;
  /** 给模型看的一行线索。 */
  detail: string;
  at: number;
}

export interface TrackerOptions {
  cfg: SidekickConfigSection;
  /** 已解析的小写隐私关键词；缺省从 cfg 里解。 */
  privacyKeywords?: readonly string[];
  /** 报错标题要稳定这么久才认，防闪窗误报。 */
  errorStableMs?: number;
  /** 同一报错标题的去重窗口。 */
  errorDedupeMs?: number;
  /** 超过这个空档视为离开过，久坐累计与卡壳判定都从新开始。 */
  idleBreakMs?: number;
}

const DEFAULT_ERROR_STABLE_MS = 3000;
const DEFAULT_ERROR_DEDUPE_MS = 10 * 60 * 1000;
const DEFAULT_IDLE_BREAK_MS = 10 * 60 * 1000;
const STUCK_MEMORY_MAX = 200;

/** 把标题压成稳定签名：去编辑器后缀、未保存标记与多余空白。 */
export function titleSignature(title: string): string {
  return String(title ?? '')
    .replace(/\s*[-–—]\s*(visual studio code|cursor|antigravity|windsurf|sublime text)\s*$/i, '')
    .replace(/^\s*[*●•]\s*/, '')
    .replace(/\s*[*●•]\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** 判定一个采样属于哪类场景。 */
export function classifyWindow(
  sample: ForegroundSample,
  cfg: SidekickConfigSection,
  privacyKeywords?: readonly string[],
): Scene {
  const keywords = privacyKeywords ?? parsePrivacyKeywords(cfg.privacyKeywords);
  if (isPrivacyWindow(sample.proc, sample.title, keywords)) return 'privacy';

  const proc = String(sample.proc ?? '').toLowerCase();
  const isBrowser = BROWSER_PROCS.some((name) => proc.includes(name));

  if (cfg.watchCoding) {
    if (!isBrowser && CODING_PROCS.some((name) => proc.includes(name))) return 'coding';
    if (isBrowser && DEBUG_TITLE_RE.test(sample.title)) return 'coding';
  }
  if (cfg.watchGames && GAMING_PROCS.some((name) => proc.includes(name))) return 'gaming';
  return 'other';
}

/** 场景的中文/英文说明，供工具回执与面板使用。 */
export function describeScene(scene: Scene, en = false): string {
  if (en) {
    if (scene === 'coding') return 'coding';
    if (scene === 'gaming') return 'gaming';
    if (scene === 'privacy') return 'privacy (blocked)';
    return 'plain desktop';
  }
  if (scene === 'coding') return '写代码';
  if (scene === 'gaming') return '玩游戏';
  if (scene === 'privacy') return '隐私保护中（已拦截）';
  return '普通桌面';
}

/**
 * 低频触发状态机。
 *
 * 判定顺序固定为 报错 > 卡壳 > 久坐：报错最有时效，久坐最可以延后。
 * 一个 tick 最多产出一个事件；触发过的报错与卡壳都用签名记住，不会反复念。
 */
export class SidekickTracker {
  private readonly opts: TrackerOptions;
  private readonly privacyKeywords: readonly string[];
  private readonly errorStableMs: number;
  private readonly errorDedupeMs: number;
  private readonly idleBreakMs: number;

  private sig = '';
  private scene: Scene = 'other';
  private since = 0;
  private lastTickAt = 0;
  private lastErrorSig = '';
  private lastErrorAt = 0;
  private readonly stuckFired = new Set<string>();
  private codingAccumMs = 0;
  private marathonFired = false;

  constructor(opts: TrackerOptions) {
    this.opts = opts;
    this.privacyKeywords = opts.privacyKeywords ?? parsePrivacyKeywords(opts.cfg.privacyKeywords);
    this.errorStableMs = Math.max(0, opts.errorStableMs ?? DEFAULT_ERROR_STABLE_MS);
    this.errorDedupeMs = Math.max(0, opts.errorDedupeMs ?? DEFAULT_ERROR_DEDUPE_MS);
    this.idleBreakMs = Math.max(60_000, opts.idleBreakMs ?? DEFAULT_IDLE_BREAK_MS);
  }

  get currentScene(): Scene {
    return this.scene;
  }

  get currentSignature(): string {
    return this.sig;
  }

  /** 当前停留时长；还没收到第一次采样时为 0。 */
  dwellMs(nowMs: number): number {
    return this.since > 0 ? Math.max(0, nowMs - this.since) : 0;
  }

  /** 累计写代码时长（毫秒）。 */
  get accumulatedCodingMs(): number {
    return this.codingAccumMs;
  }

  snapshot(nowMs: number): {
    scene: Scene;
    signature: string;
    dwellMs: number;
    codingMinutes: number;
    marathonFired: boolean;
    stuckCount: number;
  } {
    return {
      scene: this.scene,
      signature: this.sig,
      dwellMs: this.dwellMs(nowMs),
      codingMinutes: Math.floor(this.codingAccumMs / 60_000),
      marathonFired: this.marathonFired,
      stuckCount: this.stuckFired.size,
    };
  }

  reset(): void {
    this.sig = '';
    this.scene = 'other';
    this.since = 0;
    this.lastTickAt = 0;
    this.lastErrorSig = '';
    this.lastErrorAt = 0;
    this.stuckFired.clear();
    this.codingAccumMs = 0;
    this.marathonFired = false;
  }

  /**
   * 喂一次采样，返回本次该主动搭话的事件。
   * 返回的事件已经写入去重状态：调用方即使因冷却没发出去，也不会在下一 tick 再收到同一条。
   */
  tick(sample: ForegroundSample, nowMs: number): TrackerEvent | null {
    const cfg = this.opts.cfg;
    const scene = classifyWindow(sample, cfg, this.privacyKeywords);
    const sig = `${String(sample.proc ?? '').toLowerCase()}|${titleSignature(sample.title)}`;
    const dt = this.lastTickAt > 0 ? Math.max(0, nowMs - this.lastTickAt) : 0;
    this.lastTickAt = nowMs;

    if (sig !== this.sig) {
      this.sig = sig;
      this.scene = scene;
      this.since = nowMs;
    } else {
      this.scene = scene;
    }

    // 中间断过一大段（休眠、锁屏、World 停过）就不算连续久坐
    const counted = dt > this.idleBreakMs ? 0 : dt;
    if (scene === 'coding') {
      this.codingAccumMs += counted;
    } else if (dt > this.idleBreakMs) {
      this.codingAccumMs = 0;
      this.marathonFired = false;
    }

    if (scene === 'privacy') return null;

    const dwellMs = this.dwellMs(nowMs);

    // A. 报错
    if (scene === 'coding' && ERROR_TITLE_RE.test(sample.title)) {
      const stable = dwellMs >= this.errorStableMs;
      const fresh = sig !== this.lastErrorSig || nowMs - this.lastErrorAt >= this.errorDedupeMs;
      if (stable && fresh) {
        this.lastErrorSig = sig;
        this.lastErrorAt = nowMs;
        return {
          kind: 'error_detected',
          scene,
          sample,
          dwellMs,
          at: nowMs,
          detail: `前台窗口标题里出现了报错特征：「${sample.title}」`,
        };
      }
    }

    // B. 卡壳：同一个窗口待太久，且这个窗口还没被关心过
    const stuckMs = Math.floor(cfg.stuckMinutes) * 60_000;
    if (
      (scene === 'coding' || scene === 'gaming') &&
      dwellMs >= stuckMs &&
      stuckMs > 0 &&
      !this.stuckFired.has(sig)
    ) {
      if (this.stuckFired.size >= STUCK_MEMORY_MAX) this.stuckFired.clear();
      this.stuckFired.add(sig);
      return {
        kind: 'stuck_on_task',
        scene,
        sample,
        dwellMs,
        at: nowMs,
        detail: `同一个窗口已经停留 ${Math.round(dwellMs / 60_000)} 分钟没有换过：「${sample.title}」`,
      };
    }

    // C. 久坐：累计写代码到阈值
    const marathonMs = Math.floor(cfg.codingMarathonMinutes) * 60_000;
    if (!this.marathonFired && marathonMs > 0 && this.codingAccumMs >= marathonMs) {
      this.marathonFired = true;
      return {
        kind: 'marathon_coding',
        scene,
        sample,
        dwellMs,
        at: nowMs,
        detail: `累计写代码 ${Math.round(this.codingAccumMs / 60_000)} 分钟没有好好休息`,
      };
    }

    return null;
  }
}
