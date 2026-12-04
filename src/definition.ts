import { join } from 'node:path';
import { describeTools, type WorldDefinition, type WorldDescribe } from 'cortico/world.ts';
import { SIDEKICK_DEFAULTS, SIDEKICK_ID, type SidekickConfigSection } from './config.ts';
import { SIDEKICK_TOOL_DECLS } from './tools.ts';
import { MOMENT_EVENT, SNAPSHOT_EVENT, SidekickWorld } from './world.ts';

const DESCRIBE: WorldDescribe = {
  tools: describeTools(SIDEKICK_TOOL_DECLS, {
    sidekick_now: {
      zh: '读取当前前台应用、窗口标题、场景类型与停留时长，以及最近的观察记录。',
      en: 'Read the foreground app, window title, scene kind, dwell time and the latest observations.',
    },
    sidekick_peek: {
      zh: '抓拍一次当前前台窗口并离线识字，隐私窗口会被拒绝；模型支持图片时附上截图。',
      en: 'Capture the foreground window once and OCR it; privacy windows are refused and images are attached only when the model accepts them.',
    },
    sidekick_mute: {
      zh: '暂停主动搭话一段时间，或立即恢复。',
      en: 'Pause proactive nudges for a while, or resume immediately.',
    },
  }),
  events: [
    {
      type: MOMENT_EVENT,
      description: {
        zh: '抓到值得搭话的瞬间：报错、卡壳或久坐。开启主动开口时单独唤醒桌宠，否则随下一批顺带投递。',
        en: 'A moment worth speaking up about: an error, a stuck task or a long coding stretch.',
      },
      trigger: 'debounce',
    },
    {
      type: SNAPSHOT_EVENT,
      description: {
        zh: '主要工作流切换时的静默观察快照，不单独唤醒桌宠。',
        en: 'A quiet observation snapshot when the main workflow changes; never wakes the pet on its own.',
      },
      trigger: 'piggyback',
    },
  ],
};

export const SIDEKICK: WorldDefinition<SidekickConfigSection> = {
  id: SIDEKICK_ID,
  label: '看屏陪玩',
  defaults: () => structuredClone(SIDEKICK_DEFAULTS),
  create: (ctx) => {
    const dataDir = join(ctx.dataDir, SIDEKICK_ID);
    return new SidekickWorld({
      cfg: ctx.cfg,
      dataDir,
      persist: (patch) => ctx.persist(patch),
    });
  },
  describe: DESCRIBE,
};
