import type { ConfigGroup } from 'cortico/core/config-schema.ts';
import type { Language } from 'cortico/core/language.ts';
import type { WorldSection } from 'cortico/world.ts';

export const SIDEKICK_ID = 'sidekick';

/** 抓屏取证方式：标题-only 最省、ocr-only 只发文字、ocr+image 让多模态模型直接看图。 */
export type CaptureMode = 'ocr+image' | 'ocr-only' | 'title-only';

export const CAPTURE_MODES: readonly CaptureMode[] = ['ocr+image', 'ocr-only', 'title-only'];

export interface SidekickConfigSection extends WorldSection {
  enabled: boolean;
  watchCoding: boolean;
  watchGames: boolean;
  proactiveSpeak: boolean;
  captureMode: CaptureMode;
  cooldownSec: number;
  stuckMinutes: number;
  codingMarathonMinutes: number;
  privacyKeywords: string;
}

/**
 * `enabled` 固定为 false：Cortico 的契约里「是否启用」由 bot 的 declares 与部署决定，
 * World 定义层一律给 false，否则 dryMountWorld 会记一条 warning。
 */
export const SIDEKICK_DEFAULTS: SidekickConfigSection = {
  enabled: false,
  watchCoding: true,
  watchGames: false,
  proactiveSpeak: true,
  captureMode: 'ocr+image',
  cooldownSec: 180,
  stuckMinutes: 15,
  codingMarathonMinutes: 90,
  privacyKeywords:
    '.env,secret,password,密码,1password,bitwarden,keepass,登录,验证,无痕,inprivate,incognito',
};

const clampInt = (v: unknown, min: number, max: number, fallback: number): number => {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

/** 限制冷却秒数到 30..1800。 */
export function clampCooldownSec(v: unknown): number {
  return clampInt(v, 30, 1800, SIDEKICK_DEFAULTS.cooldownSec);
}

/** 限制卡壳判定分钟数到 5..120。 */
export function clampStuckMinutes(v: unknown): number {
  return clampInt(v, 5, 120, SIDEKICK_DEFAULTS.stuckMinutes);
}

/** 限制连续敲代码提醒阈值到 30..240。 */
export function clampMarathonMinutes(v: unknown): number {
  return clampInt(v, 30, 240, SIDEKICK_DEFAULTS.codingMarathonMinutes);
}

/** 规范抓屏方式，非法值回退到默认。 */
export function normalizeCaptureMode(v: unknown): CaptureMode {
  const s = String(v ?? '').trim().toLowerCase();
  return (CAPTURE_MODES as readonly string[]).includes(s) ? (s as CaptureMode) : SIDEKICK_DEFAULTS.captureMode;
}

const at = (key: string): string => `worlds.${SIDEKICK_ID}.${key}`;

/** 生成 Cortico WebUI 表单的配置组声明。 */
export function configGroups(language: Language = 'zh'): ConfigGroup[] {
  const en = language === 'en';
  return [
    {
      id: `world:${SIDEKICK_ID}.watch`,
      owner: `world:${SIDEKICK_ID}`,
      schema: {
        type: 'object',
        title: en ? 'What to Watch' : '观察范围',
        properties: {
          [at('enabled')]: {
            type: 'boolean',
            title: en ? 'Enable Screen Sidekick' : '启用看屏陪玩',
            description: en
              ? 'Watch the foreground window and speak up on errors, stuck tasks and long coding sessions.'
              : '观察前台窗口，在报错、卡壳与久坐时轻轻搭一句话。',
            'x-hot': true,
          },
          [at('watchCoding')]: {
            type: 'boolean',
            title: en ? 'Watch Coding' : '关注写代码',
            description: en
              ? 'Watch IDE, terminal, engine editors and local debugging pages.'
              : '监听 IDE、终端、Godot/Unity 编辑器与本地调试页面。',
            'x-hot': true,
          },
          [at('watchGames')]: {
            type: 'boolean',
            title: en ? 'Watch Games' : '关注游戏',
            description: en
              ? 'Also watch game windows. Off by default so it does not overlap another game-aware World.'
              : '同时关注游戏窗口。默认关闭，避免与已装的游戏陪玩 World 重复提醒。',
            'x-hot': true,
          },
          [at('proactiveSpeak')]: {
            type: 'boolean',
            title: en ? 'Speak Up Proactively' : '主动开口',
            description: en
              ? 'When off, observations still reach the pet but only ride along with the next batch instead of waking it.'
              : '关闭后仍会记录观察，但不单独唤醒桌宠，只在下一批事件里顺带提到。',
            'x-hot': true,
          },
          [at('captureMode')]: {
            type: 'string',
            title: en ? 'Capture Mode' : '抓屏方式',
            description: en
              ? 'ocr+image sends text plus a JPEG (image only reaches a multimodal model); ocr-only sends text only; title-only never captures the screen.'
              : 'ocr+image 同时给文字与截图（只有多模态模型才会收到图）；ocr-only 只给识别文字；title-only 完全不抓屏。',
            enum: [...CAPTURE_MODES],
            'x-hot': true,
          },
          [at('privacyKeywords')]: {
            type: 'string',
            title: en ? 'Privacy Keywords' : '隐私关键词',
            description: en
              ? 'Comma separated. A window whose process or title contains any of them is never captured.'
              : '逗号分隔。进程名或窗口标题命中任一关键词时，绝不抓屏与识字。',
            'x-hot': true,
          },
        },
      },
    },
    {
      id: `world:${SIDEKICK_ID}.pace`,
      owner: `world:${SIDEKICK_ID}`,
      schema: {
        type: 'object',
        title: en ? 'Pace & Limits' : '节奏与阈值',
        properties: {
          [at('cooldownSec')]: {
            type: 'integer',
            title: en ? 'Cooldown (s)' : '冷却秒数',
            description: en
              ? 'Smallest gap between two proactive nudges.'
              : '两次主动搭话之间至少隔这么久，防止碎嘴。',
            minimum: 30,
            maximum: 1800,
            'x-suffix': 's',
            'x-hot': true,
          },
          [at('stuckMinutes')]: {
            type: 'integer',
            title: en ? 'Stuck Minutes' : '卡壳分钟数',
            description: en
              ? 'Staying on the same window this long counts as stuck and nudges once.'
              : '在同一个窗口停留这么久仍未换窗口，视为卡住并关心一次。',
            minimum: 5,
            maximum: 120,
            'x-suffix': 'min',
            'x-hot': true,
          },
          [at('codingMarathonMinutes')]: {
            type: 'integer',
            title: en ? 'Marathon Minutes' : '连续久坐分钟数',
            description: en
              ? 'Total coding time that earns a "go drink some water" nudge.'
              : '累计写代码满这么久，提醒起身喝水。',
            minimum: 30,
            maximum: 240,
            'x-suffix': 'min',
            'x-hot': true,
          },
        },
      },
    },
  ];
}
