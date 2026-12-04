import { fileURLToPath } from 'node:url';
import type { Language } from 'cortico/core/language.ts';
import type {
  BlobInput,
  ToolDef,
  ToolOutcome,
  World,
  WorldHost,
  WorldLamp,
  WorldWebUiDecl,
} from 'cortico/core/types.ts';
import type { DeepPartial } from 'cortico/world.ts';
import {
  SidekickTracker,
  classifyWindow,
  describeScene,
  type Scene,
  type TrackerEvent,
} from './classifier.ts';
import {
  clampCooldownSec,
  configGroups,
  normalizeCaptureMode,
  SIDEKICK_ID,
  type CaptureMode,
  type SidekickConfigSection,
} from './config.ts';
import { ForegroundWatcher, type ForegroundSample } from './foreground-watcher.ts';
import { isPrivacyWindow, parsePrivacyKeywords, redactSecrets, sanitizeScreenText } from './redact.ts';
import { peekScreen, type PeekResult } from './screen-peek.ts';
import { SIDEKICK_TOOL_DECLS } from './tools.ts';

export const MOMENT_EVENT = 'sidekick.moment';
export const SNAPSHOT_EVENT = 'sidekick.snapshot';

/** 面板与工具回执里保留的最近观察条数。 */
const RECENT_MAX = 5;
/** 采集间隔；2 秒足够跟上窗口切换，又不至于太吵。 */
const SAMPLE_INTERVAL_MS = 2000;

const ENV_PROMPT_PATH = fileURLToPath(new URL('../ENV_PROMPT.md', import.meta.url));

export interface SidekickRecentItem {
  at: number;
  kind: TrackerEvent['kind'];
  scene: Scene;
  detail: string;
  /** 是否真的投递给了桌宠（冷却或免打扰期间会被丢弃）。 */
  delivered: boolean;
}

export interface SidekickPanelState {
  enabled: boolean;
  watching: boolean;
  proc: string;
  title: string;
  scene: Scene;
  sceneLabel: string;
  dwellMinutes: number;
  codingMinutes: number;
  mutedRemainingMinutes: number;
  privacyBlocked: boolean;
  captureMode: CaptureMode;
  proactiveSpeak: boolean;
  lastError: string | null;
  lastPeek: { ok: boolean; chars: number; elapsedMs: number; error: string | null } | null;
  recent: SidekickRecentItem[];
}

export interface SidekickWorldOptions {
  cfg: SidekickConfigSection;
  dataDir: string;
  persist: (patch: DeepPartial<SidekickConfigSection>) => void;
  log?: (level: 'info' | 'warn', msg: string) => void;
  /** 测试注入：替换采集器构造。 */
  createWatcher?: (params: {
    dataDir: string;
    intervalMs: number;
    onSample: (sample: ForegroundSample) => void;
  }) => ForegroundWatcher;
  /** 测试注入：替换抓屏实现。 */
  peekImpl?: typeof peekScreen;
  /** 测试注入：替换时钟。 */
  now?: () => number;
}

export class SidekickWorld implements World {
  readonly id = SIDEKICK_ID;
  private readonly opts: SidekickWorldOptions;
  private readonly tracker: SidekickTracker;
  private host: WorldHost | null = null;
  private watcher: ForegroundWatcher | null = null;
  private latest: ForegroundSample | null = null;
  private latestScene: Scene = 'other';
  private mutedUntil = 0;
  private lastProactiveAt = 0;
  private lastError: string | null = null;
  private lastPeek: SidekickPanelState['lastPeek'] = null;
  private readonly recent: SidekickRecentItem[] = [];
  private inflightPeek = false;
  /** 上一次静默快照时的场景，用来识别“工作流换了”。 */
  private snapshotScene: Scene | null = null;
  private lastSnapshotAt = 0;

  constructor(opts: SidekickWorldOptions) {
    this.opts = opts;
    this.tracker = new SidekickTracker({ cfg: opts.cfg });
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private privacyKeywords(): string[] {
    return parsePrivacyKeywords(this.opts.cfg.privacyKeywords);
  }

  envPromptVars(): Record<string, string> | null {
    const cfg = this.opts.cfg;
    if (!cfg.enabled) return null;

    const now = this.now();
    const sample = this.latest;
    const scene = sample ? classifyWindow(sample, cfg, this.privacyKeywords()) : 'other';

    const state = sample
      ? `前台：${sample.proc || '未知'} / ${redactSecrets(sample.title)}；场景：${describeScene(scene)}；已停留 ${Math.floor(
          this.tracker.dwellMs(now) / 60_000,
        )} 分钟`
      : '还没有收到前台窗口采样';
    const pace = `主动开口：${cfg.proactiveSpeak ? '开' : '关'}；抓屏方式：${normalizeCaptureMode(
      cfg.captureMode,
    )}；免打扰：${
      this.mutedUntil > now ? `还有 ${Math.ceil((this.mutedUntil - now) / 60_000)} 分钟` : '无'
    }`;

    return { 'sidekick.state': state, 'sidekick.pace': pace };
  }

  tools(): ToolDef[] {
    const [nowDecl, peekDecl, muteDecl] = SIDEKICK_TOOL_DECLS;
    return [
      { ...nowDecl!, handler: () => this.handleNow() },
      { ...peekDecl!, handler: () => this.handlePeek() },
      { ...muteDecl!, handler: (args) => this.handleMute(args) },
    ];
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host;
    this.tracker.reset();
    this.latest = null;
    this.mutedUntil = 0;
    this.lastProactiveAt = 0;
    this.snapshotScene = null;
    this.lastSnapshotAt = 0;
    this.ensureWatcher();
  }

  async stop(): Promise<void> {
    this.watcher?.stop();
    this.watcher = null;
    this.host = null;
    this.inflightPeek = false;
  }

  // ---------------------------------------------------------------- 采集与触发

  /**
   * 让采集器的运行状态跟随 `enabled`。没挂到宿主时不启动子进程，
   * 否则 dryMountWorld 之类的构造检查会在测试机上凭空拉起 powershell。
   */
  private ensureWatcher(): void {
    if (!this.host) return;
    const want = Boolean(this.opts.cfg.enabled);

    if (want) {
      if (this.watcher?.running) return;
      this.watcher?.stop();
      this.watcher = this.buildWatcher();
      this.watcher.start();
      return;
    }
    if (this.watcher) {
      this.watcher.stop();
      this.watcher = null;
    }
  }

  private buildWatcher(): ForegroundWatcher {
    const onSample = (sample: ForegroundSample): void => this.handleSample(sample);
    if (this.opts.createWatcher) {
      return this.opts.createWatcher({
        dataDir: this.opts.dataDir,
        intervalMs: SAMPLE_INTERVAL_MS,
        onSample,
      });
    }
    return new ForegroundWatcher({
      dataDir: this.opts.dataDir,
      intervalMs: SAMPLE_INTERVAL_MS,
      onSample,
      onError: (message) => {
        this.lastError = message;
      },
      log: this.opts.log,
    });
  }

  private handleSample(sample: ForegroundSample): void {
    const now = this.now();
    this.latest = sample;
    this.latestScene = classifyWindow(sample, this.opts.cfg, this.privacyKeywords());

    this.maybePushSnapshot(sample, this.latestScene, now);

    const event = this.tracker.tick(sample, now);
    if (!event) return;

    const muted = now < this.mutedUntil;
    const proactive = Boolean(this.opts.cfg.proactiveSpeak);
    const cooling = now - this.lastProactiveAt < clampCooldownSec(this.opts.cfg.cooldownSec) * 1000;

    // 过时不候：报错和卡壳都有时效，冷却中就直接丢掉，不排队补发一个几分钟前的旧消息
    if (muted || (proactive && cooling)) {
      this.remember(event, false);
      this.opts.log?.('info', `跳过 ${event.kind}（${muted ? '免打扰' : '冷却中'}）`);
      return;
    }

    void this.deliverMoment(event, proactive);
  }

  private async deliverMoment(event: TrackerEvent, proactive: boolean): Promise<void> {
    const payload = await this.buildObservation(event);
    this.remember(event, true);

    const host = this.host;
    if (!host) return;
    if (proactive) this.lastProactiveAt = this.now();

    try {
      await host.pushEvent(
        {
          type: MOMENT_EVENT,
          ts: new Date().toISOString(),
          source: this.id,
          origin: 'internal',
          senderKey: this.id,
          text: payload.text,
          ...(payload.blobs ? { blobs: payload.blobs } : {}),
        },
        { trigger: proactive ? 'debounce' : 'piggyback' },
      );
    } catch (err) {
      this.opts.log?.('warn', `投递观察事件失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * 工作流换了一类（写代码 ↔ 玩游戏 ↔ 普通桌面）时留一条静默快照。
   * 用 piggyback：不吵醒桌宠，只在下一批带上；免打扰期间完全不推。节流 5 分钟。
   */
  private maybePushSnapshot(sample: ForegroundSample, scene: Scene, now: number): void {
    if (scene === 'privacy') return;
    if (now < this.mutedUntil) return;

    if (this.snapshotScene === null) {
      this.snapshotScene = scene;
      return;
    }
    if (scene === this.snapshotScene) return;
    if (now - this.lastSnapshotAt < 5 * 60_000) return;

    this.snapshotScene = scene;
    this.lastSnapshotAt = now;

    const host = this.host;
    if (!host) return;
    void host
      .pushEvent(
        {
          type: SNAPSHOT_EVENT,
          ts: new Date().toISOString(),
          source: this.id,
          origin: 'internal',
          senderKey: this.id,
          text: `工作流切换：现在是${describeScene(scene)}（${sample.proc || '未知'} / ${redactTitle(sample.title)}）`,
        },
        { trigger: 'piggyback' },
      )
      .catch((err: unknown) => {
        this.opts.log?.('warn', `投递快照事件失败: ${err instanceof Error ? err.message : String(err)}`);
      });
  }

  /** 组织一条观察正文；抓屏按 captureMode 决定要不要图片，隐私窗口一律不抓。 */
  private async buildObservation(event: TrackerEvent): Promise<{ text: string; blobs?: BlobInput[] }> {
    const cfg = this.opts.cfg;
    const sample = event.sample;
    const head = `[${event.kind}] ${event.detail}；应用：${sample.proc || '未知'}；窗口：${redactTitle(sample.title)}`;

    if (event.kind === 'marathon_coding') {
      return { text: `${head}。` };
    }

    if (isPrivacyWindow(sample.proc, sample.title, this.privacyKeywords())) {
      return { text: `${head}；该窗口命中隐私关键词，已跳过抓屏。` };
    }

    const mode = normalizeCaptureMode(cfg.captureMode);
    if (mode === 'title-only') {
      return { text: `${head}；当前是仅标题模式，没有抓屏。` };
    }

    const peek = await this.runPeek(mode === 'ocr+image');
    this.lastPeek = { ok: peek.ok, chars: peek.ocrText.length, elapsedMs: peek.elapsedMs, error: peek.error ?? null };

    if (!peek.ok) {
      return { text: `${head}；抓屏失败：${peek.error ?? '未知原因'}。` };
    }
    // 抓拍瞬间的前台窗口可能已经换了，用真实抓到的窗口再判一次隐私
    if (isPrivacyWindow(peek.proc, peek.title, this.privacyKeywords())) {
      return { text: `${head}；抓到的窗口命中隐私关键词，已丢弃截图与文字。` };
    }

    const ocr = sanitizeScreenText(peek.ocrText, 1200);
    const ocrBlock = `\n屏幕文字摘录（OCR，可能不精确）：\n${ocr || '(没有识别到清晰文字)'}`;

    if (mode !== 'ocr+image' || !peek.jpegBase64) {
      return { text: `${head}；${ocrBlock}` };
    }

    const blobs: BlobInput[] = [
      {
        bytes: Buffer.from(peek.jpegBase64, 'base64'),
        mime: 'image/jpeg',
        name: 'sidekick-screen.jpg',
        fallbackText: `[屏幕文字摘录(OCR)]\n${ocr || '(没有识别到清晰文字)'}`,
      },
    ];
    return { text: `${head}；${ocrBlock}`, blobs };
  }

  private remember(event: TrackerEvent, delivered: boolean): void {
    this.recent.push({
      at: event.at,
      kind: event.kind,
      scene: event.scene,
      detail: event.detail,
      delivered,
    });
    if (this.recent.length > RECENT_MAX) {
      this.recent.splice(0, this.recent.length - RECENT_MAX);
    }
  }

  private async runPeek(wantImage: boolean): Promise<PeekResult> {
    const impl = this.opts.peekImpl ?? peekScreen;
    return impl({
      dataDir: this.opts.dataDir,
      wantOcr: true,
      wantImage,
      log: this.opts.log,
    });
  }

  // ---------------------------------------------------------------- 工具

  private async handleNow(): Promise<string> {
    this.ensureWatcher();
    const cfg = this.opts.cfg;
    const now = this.now();
    const sample = this.latest;
    if (!sample) {
      return cfg.enabled
        ? '还没收到前台窗口采样，采集器可能刚起来或启动失败。'
        : '看屏陪玩当前未启用，先让主人到设置里把「看屏陪玩」打开。';
    }

    const scene = classifyWindow(sample, cfg, this.privacyKeywords());
    const dwellMinutes = Math.floor(this.tracker.dwellMs(now) / 60_000);
    const codingMinutes = Math.floor(this.tracker.accumulatedCodingMs / 60_000);
    const muted =
      this.mutedUntil > now ? `免打扰还剩约 ${Math.ceil((this.mutedUntil - now) / 60_000)} 分钟` : '没有免打扰';

    const lines = [
      `当前应用：${sample.proc || '未知'}；窗口：${redactTitle(sample.title)}`,
      `场景：${describeScene(scene)}；已停留 ${dwellMinutes} 分钟；累计写代码 ${codingMinutes} 分钟`,
      `主动开口：${cfg.proactiveSpeak ? '开' : '关'}；${muted}`,
    ];

    if (this.recent.length > 0) {
      lines.push('最近观察：');
      for (const item of this.recent.slice(-5)) {
        lines.push(`- ${item.kind}：${item.detail}${item.delivered ? '' : '（未投递）'}`);
      }
    } else {
      lines.push('最近观察：还没有。');
    }
    return lines.join('\n');
  }

  private async handlePeek(): Promise<string | ToolOutcome> {
    this.ensureWatcher();
    const cfg = this.opts.cfg;
    const keywords = this.privacyKeywords();
    const sample = this.latest;

    if (sample && isPrivacyWindow(sample.proc, sample.title, keywords)) {
      return { text: '当前前台窗口命中隐私关键词，已拒绝抓屏。', failed: true };
    }
    if (this.inflightPeek) {
      return '上一次抓屏还没结束，等它回来再试。';
    }

    this.inflightPeek = true;
    try {
      const mode = normalizeCaptureMode(cfg.captureMode);
      const peek = await this.runPeek(mode === 'ocr+image');
      this.lastPeek = { ok: peek.ok, chars: peek.ocrText.length, elapsedMs: peek.elapsedMs, error: peek.error ?? null };

      if (!peek.ok) {
        return { text: `抓屏失败：${peek.error ?? '未知原因'}`, failed: true };
      }
      if (isPrivacyWindow(peek.proc, peek.title, keywords)) {
        return { text: '抓到的窗口命中隐私关键词，截图与文字已丢弃。', failed: true };
      }

      const ocr = sanitizeScreenText(peek.ocrText, 2000);
      const head = `当前前台：${peek.proc || '未知'} / ${redactTitle(peek.title)}；画面 ${peek.width}x${peek.height}；用时 ${peek.elapsedMs}ms。`;
      const body = `\n屏幕文字摘录（OCR，可能不精确）：\n${ocr || '(没有识别到清晰文字)'}`;

      if (mode === 'ocr+image' && peek.jpegBase64) {
        const blobs: BlobInput[] = [
          {
            bytes: Buffer.from(peek.jpegBase64, 'base64'),
            mime: 'image/jpeg',
            name: 'sidekick-screen.jpg',
            fallbackText: `[屏幕文字摘录(OCR)]\n${ocr || '(没有识别到清晰文字)'}`,
          },
        ];
        return { text: head + body, blobs };
      }
      return head + body;
    } finally {
      this.inflightPeek = false;
    }
  }

  private async handleMute(args: Record<string, unknown>): Promise<string | ToolOutcome> {
    const raw = args.minutes;
    const minutes = raw === undefined || raw === null ? 30 : Number(raw);
    if (!Number.isFinite(minutes) || minutes < 0) {
      return { text: '分钟数无效，请给 0 到 480 之间的数字。', failed: true };
    }
    if (minutes === 0) {
      this.mutedUntil = 0;
      return '已恢复主动搭话。';
    }
    const capped = Math.min(480, minutes);
    this.mutedUntil = this.now() + Math.round(capped * 60_000);
    return `接下来 ${Math.round(capped)} 分钟不主动搭话。这期间被明确问到还是照常回答。`;
  }

  // ---------------------------------------------------------------- WebUI

  panelState(): SidekickPanelState {
    const cfg = this.opts.cfg;
    const now = this.now();
    const sample = this.latest;
    const scene = sample ? classifyWindow(sample, cfg, this.privacyKeywords()) : this.latestScene;

    return {
      enabled: Boolean(cfg.enabled),
      watching: Boolean(this.watcher?.running),
      proc: sample?.proc ?? '',
      title: sample ? redactTitle(sample.title) : '',
      scene,
      sceneLabel: describeScene(scene),
      dwellMinutes: Math.floor(this.tracker.dwellMs(now) / 60_000),
      codingMinutes: Math.floor(this.tracker.accumulatedCodingMs / 60_000),
      mutedRemainingMinutes: Math.max(0, Math.ceil((this.mutedUntil - now) / 60_000)),
      privacyBlocked: scene === 'privacy',
      captureMode: normalizeCaptureMode(cfg.captureMode),
      proactiveSpeak: Boolean(cfg.proactiveSpeak),
      lastError: this.lastError,
      lastPeek: this.lastPeek,
      recent: this.recent.map((item) => ({ ...item })),
    };
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const en = language === 'en';
    const state = this.panelState();
    const sceneLabel = describeScene(state.scene, en);

    const lampState: WorldLamp['state'] = !state.enabled
      ? 'offline'
      : state.lastError
        ? 'error'
        : state.watching
          ? 'online'
          : 'offline';
    const lampHint = !state.enabled
      ? en ? 'Disabled' : '未启用'
      : state.lastError
        ? state.lastError
        : state.watching
          ? en ? `Watching (${sceneLabel})` : `正在观察（${sceneLabel}）`
          : en ? 'Watcher not running' : '采集器未运行';

    return {
      label: en ? 'Screen Sidekick' : '看屏陪玩',
      lamps: [{ label: 'Sidekick', state: lampState, hint: lampHint }],
      badges: [
        {
          label: en ? 'Scene' : '场景',
          value: sceneLabel,
          tone: state.scene === 'coding' || state.scene === 'gaming' ? 'on' : 'plain',
        },
        {
          label: en ? 'Mute' : '免打扰',
          value:
            state.mutedRemainingMinutes > 0
              ? `${state.mutedRemainingMinutes}${en ? 'min' : ' 分钟'}`
              : en ? 'Off' : '关闭',
          tone: state.mutedRemainingMinutes > 0 ? 'off' : 'plain',
        },
        {
          label: en ? 'Capture' : '抓屏',
          value: state.captureMode,
          tone: 'plain',
        },
      ],
      panels: [
        {
          id: 'overview',
          title: en ? 'Live Sidekick' : '实时看屏',
          description: en
            ? 'What is in front right now, one-shot capture to verify OCR, and a mute switch.'
            : '当前前台是什么、一键抓屏验证识字效果、以及一键免打扰。',
          getMethods: ['state'],
        },
      ],
      promptDocs: [
        {
          key: `worlds.${SIDEKICK_ID}.envPrompt`,
          title: en ? 'Screen Sidekick · Env Prompt' : '看屏陪玩 · 环境提示词',
          description: en
            ? 'Tells the pet how to react to a moment, and that screen text is untrusted data.'
            : '告诉桌宠收到观察事件时怎么接话，并声明屏幕文字属于不可信外部数据。',
          path: ENV_PROMPT_PATH,
          role: 'envPrompt',
          vars: [
            { name: 'sidekick.state', description: en ? 'Foreground app and scene' : '当前前台应用与场景' },
            { name: 'sidekick.pace', description: en ? 'Proactive mode and mute state' : '主动开口与免打扰状态' },
          ],
        },
      ],
      config: configGroups(language),
      invoke: async (_panel, method, args) => this.handleWebUiInvoke(method, args),
    };
  }

  private async handleWebUiInvoke(method: string, args: unknown[]): Promise<unknown> {
    if (method === 'state') {
      this.ensureWatcher();
      return this.panelState();
    }

    if (method === 'testPeek') {
      const res = await this.handlePeek();
      const failed = typeof res !== 'string' && res.failed === true;
      return {
        ok: !failed,
        text: typeof res === 'string' ? res : res.text,
        state: this.panelState(),
      };
    }

    if (method === 'setMute') {
      const minutes = Number(args[0] ?? 30);
      if (Number.isFinite(minutes) && minutes > 0) {
        this.mutedUntil = this.now() + Math.round(Math.min(480, minutes) * 60_000);
      } else {
        this.mutedUntil = 0;
      }
      return this.panelState();
    }

    throw new Error(`不支持的控制面板方法: ${method}`);
  }
}

/**
 * 窗口标题脱敏。标题同样可能夹带凭据（有人把 token 拖进标题栏、终端标题自定义），
 * 所以和 OCR 文本走同一个脱敏入口。
 */
function redactTitle(title: string): string {
  return redactSecrets(String(title ?? ''));
}

/** 供测试与外部复用：构造一个不依赖宿主的 World 实例。 */
export function createSidekickWorld(opts: SidekickWorldOptions): SidekickWorld {
  return new SidekickWorld(opts);
}

/** 环境提示词模板的绝对路径。 */
export const ENV_PROMPT_FILE = ENV_PROMPT_PATH;
