import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ToolCallContext, WorldHost } from 'cortico/core/types.ts';
import { nullLogger } from 'cortico/core/util.ts';
import {
  MOMENT_EVENT,
  SIDEKICK_DEFAULTS,
  SNAPSHOT_EVENT,
  SidekickWorld,
  type ForegroundSample,
  type ForegroundWatcher,
  type PeekOptions,
  type PeekResult,
  type SidekickConfigSection,
} from '../src/index.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const dummyCtx: ToolCallContext = { role: 'main', log: nullLogger() };

type PushedRecord = {
  event: { type: string; text: string; blobs?: Array<{ mime: string; fallbackText: string }> };
  opts?: { trigger?: string };
};

/** 记录 start/stop 的假采集器；onSample 由 harness 暴露成 emit。 */
class FakeWatcher {
  running = false;
  startCount = 0;
  stopCount = 0;

  start(): void {
    this.startCount += 1;
    this.running = true;
  }

  stop(): void {
    this.stopCount += 1;
    this.running = false;
  }
}

const JPEG_B64 = Buffer.from('fake-jpeg').toString('base64');

function harness(options: {
  cfgPatch?: Partial<SidekickConfigSection>;
  peek?: (o: PeekOptions) => Promise<PeekResult>;
} = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'sidekick-world-'));
  tempDirs.push(dataDir);

  const cfg: SidekickConfigSection = {
    ...structuredClone(SIDEKICK_DEFAULTS),
    enabled: true,
    ...(options.cfgPatch ?? {}),
  };

  let clock = 1_000_000;
  const watcher = new FakeWatcher();
  let emit: ((sample: ForegroundSample) => void) | null = null;
  const peekCalls: PeekOptions[] = [];
  const pushed: PushedRecord[] = [];

  const world = new SidekickWorld({
    cfg,
    dataDir,
    persist: () => {},
    now: () => clock,
    createWatcher: (params) => {
      emit = params.onSample;
      return watcher as unknown as ForegroundWatcher;
    },
    peekImpl: async (o) => {
      peekCalls.push(o);
      if (options.peek) return options.peek(o);
      return {
        ok: true,
        proc: 'Code',
        title: 'main.ts',
        width: 1280,
        height: 800,
        ocrText: 'TypeError: x is undefined',
        jpegBase64: JPEG_B64,
        elapsedMs: 7,
      };
    },
  });

  const host = {
    pushEvent: (async (event: unknown, pushOptions?: unknown) => {
      pushed.push({ event: event as PushedRecord['event'], opts: pushOptions as PushedRecord['opts'] });
      return { ...(event as object), cursor: pushed.length, origin: 'internal' } as never;
    }) as WorldHost['pushEvent'],
  } as unknown as WorldHost;

  const send = (sample: ForegroundSample): void => {
    if (!emit) throw new Error('采集器还没启动，emit 不可用');
    emit(sample);
  };

  return {
    world,
    host,
    cfg,
    watcher,
    peekCalls,
    pushed,
    send,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

function win(proc: string, title: string): ForegroundSample {
  return { pid: 4321, proc, title, width: 1280, height: 800 };
}

const ERR_WIN = win('Code', 'TypeError: cannot read property of undefined');

const toolOf = (world: SidekickWorld, name: string) => world.tools().find((t) => t.name === name)!;

describe('Module 3: SidekickWorld lifecycle & tools', () => {
  it('starts the watcher on start() and kills it on stop()', async () => {
    const h = harness();
    await h.world.start(h.host);
    expect(h.watcher.startCount).toBe(1);
    expect(h.watcher.running).toBe(true);

    await h.world.stop();
    expect(h.watcher.stopCount).toBeGreaterThanOrEqual(1);
    expect(h.watcher.running).toBe(false);
  });

  it('mutes and resumes through sidekick_mute', async () => {
    const h = harness();
    await h.world.start(h.host);
    const mute = toolOf(h.world, 'sidekick_mute');

    const muted = await mute.handler({ minutes: 30 }, dummyCtx);
    expect(String(typeof muted === 'string' ? muted : muted.text)).toContain('30');
    expect(h.world.panelState().mutedRemainingMinutes).toBeGreaterThan(0);

    const resumed = await mute.handler({ minutes: 0 }, dummyCtx);
    expect(String(typeof resumed === 'string' ? resumed : resumed.text)).toContain('恢复');
    expect(h.world.panelState().mutedRemainingMinutes).toBe(0);
  });

  it('reports a clear message from sidekick_now before the first sample', async () => {
    const h = harness();
    await h.world.start(h.host);
    const res = await toolOf(h.world, 'sidekick_now').handler({}, dummyCtx);
    expect(String(res)).toContain('还没收到');
  });

  it('refuses to peek a privacy window', async () => {
    const h = harness();
    await h.world.start(h.host);
    h.send(win('1Password', '我的保险库'));

    const res = await toolOf(h.world, 'sidekick_peek').handler({}, dummyCtx);
    expect(res).toMatchObject({ failed: true });
    expect(h.peekCalls).toHaveLength(0);
  });

  it('returns OCR text plus a JPEG blob from sidekick_peek', async () => {
    const h = harness();
    await h.world.start(h.host);
    h.send(win('Code', 'main.ts'));

    const res = await toolOf(h.world, 'sidekick_peek').handler({}, dummyCtx);
    expect(typeof res).toBe('object');
    const outcome = res as { text: string; blobs?: Array<{ mime: string; fallbackText: string }> };
    expect(outcome.text).toContain('TypeError');
    expect(outcome.blobs).toHaveLength(1);
    expect(outcome.blobs?.[0]?.mime).toBe('image/jpeg');
    expect(outcome.blobs?.[0]?.fallbackText).toContain('TypeError');
  });
});

describe('Module 3: proactive moments', () => {
  it('delivers an error moment with OCR text and a JPEG blob', async () => {
    const h = harness();
    await h.world.start(h.host);

    h.send(ERR_WIN);
    h.advance(3500);
    h.send(ERR_WIN);

    await vi.waitFor(() => {
      expect(h.pushed).toHaveLength(1);
    });

    const sent = h.pushed[0]!;
    expect(sent.event.type).toBe(MOMENT_EVENT);
    expect(sent.opts?.trigger).toBe('debounce');
    expect(sent.event.text).toContain('error_detected');
    expect(sent.event.text).toContain('TypeError');
    expect(sent.event.blobs).toHaveLength(1);
    expect(h.peekCalls[0]?.wantImage).toBe(true);
    expect(h.peekCalls[0]?.wantOcr).toBe(true);
  });

  it('never captures the screen in title-only mode', async () => {
    const h = harness({ cfgPatch: { captureMode: 'title-only' } });
    await h.world.start(h.host);

    h.send(ERR_WIN);
    h.advance(3500);
    h.send(ERR_WIN);

    await vi.waitFor(() => {
      expect(h.pushed).toHaveLength(1);
    });
    expect(h.peekCalls).toHaveLength(0);
    expect(h.pushed[0]?.event.blobs).toBeUndefined();
    expect(h.pushed[0]?.event.text).toContain('仅标题模式');
  });

  it('keeps the text but skips the image in ocr-only mode', async () => {
    const h = harness({ cfgPatch: { captureMode: 'ocr-only' } });
    await h.world.start(h.host);

    h.send(ERR_WIN);
    h.advance(3500);
    h.send(ERR_WIN);

    await vi.waitFor(() => {
      expect(h.pushed).toHaveLength(1);
    });
    expect(h.peekCalls[0]?.wantImage).toBe(false);
    expect(h.pushed[0]?.event.blobs).toBeUndefined();
    expect(h.pushed[0]?.event.text).toContain('TypeError');
  });

  it('drops a moment caught during cooldown instead of queueing it', async () => {
    const h = harness({ cfgPatch: { cooldownSec: 30 } });
    await h.world.start(h.host);

    h.send(ERR_WIN);
    h.advance(3500);
    h.send(ERR_WIN);
    await vi.waitFor(() => {
      expect(h.pushed).toHaveLength(1);
    });

    // 换另一个报错窗口，仍然处在 30 秒冷却里
    const second = win('Code', 'ReferenceError: foo is not defined');
    h.send(second);
    h.advance(3500);
    h.send(second);
    await new Promise((r) => setTimeout(r, 40));

    expect(h.pushed).toHaveLength(1);
    const recent = h.world.panelState().recent;
    expect(recent.at(-1)?.delivered).toBe(false);
  });

  it('leaves a quiet snapshot when the kind of work changes', async () => {
    const h = harness();
    await h.world.start(h.host);

    // 第一采样只是立个基线，不推快照
    h.send(win('Code', 'a.ts'));
    h.advance(6 * 60_000);
    h.send(win('notepad', '笔记'));

    await vi.waitFor(() => {
      expect(h.pushed).toHaveLength(1);
    });
    expect(h.pushed[0]?.event.type).toBe(SNAPSHOT_EVENT);
    expect(h.pushed[0]?.opts?.trigger).toBe('piggyback');
    expect(h.pushed[0]?.event.text).toContain('工作流切换');
  });

  it('stays silent on privacy windows', async () => {
    const h = harness();
    await h.world.start(h.host);

    const vault = win('1Password', '我的保险库');
    h.send(vault);
    h.advance(3500);
    h.send(vault);
    await new Promise((r) => setTimeout(r, 40));

    expect(h.pushed).toHaveLength(0);
    expect(h.peekCalls).toHaveLength(0);
    expect(h.world.panelState().scene).toBe('privacy');
  });

  it('rides along with the next batch when proactive speaking is off', async () => {
    const h = harness({ cfgPatch: { proactiveSpeak: false } });
    await h.world.start(h.host);

    h.send(ERR_WIN);
    h.advance(3500);
    h.send(ERR_WIN);

    await vi.waitFor(() => {
      expect(h.pushed).toHaveLength(1);
    });
    expect(h.pushed[0]?.opts?.trigger).toBe('piggyback');
  });

  it('discards the capture when the freshly peeked window turns out to be private', async () => {
    const h = harness({
      peek: async () => ({
        ok: true,
        proc: '1Password',
        title: '保险库',
        width: 800,
        height: 600,
        ocrText: 'master password',
        jpegBase64: JPEG_B64,
        elapsedMs: 5,
      }),
    });
    await h.world.start(h.host);

    h.send(ERR_WIN);
    h.advance(3500);
    h.send(ERR_WIN);

    await vi.waitFor(() => {
      expect(h.pushed).toHaveLength(1);
    });
    expect(h.pushed[0]?.event.blobs).toBeUndefined();
    expect(h.pushed[0]?.event.text).toContain('已丢弃');
    expect(h.pushed[0]?.event.text).not.toContain('master password');
  });
});
