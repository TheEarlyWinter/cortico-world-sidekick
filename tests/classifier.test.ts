import { describe, expect, it } from 'vitest';
import {
  SIDEKICK_DEFAULTS,
  SidekickTracker,
  classifyWindow,
  describeScene,
  isPrivacyWindow,
  normalizeOcrText,
  parsePrivacyKeywords,
  redactSecrets,
  titleSignature,
  type ForegroundSample,
  type SidekickConfigSection,
} from '../src/index.ts';

function cfg(patch: Partial<SidekickConfigSection> = {}): SidekickConfigSection {
  return { ...structuredClone(SIDEKICK_DEFAULTS), enabled: true, ...patch };
}

function win(proc: string, title: string): ForegroundSample {
  return { pid: 1234, proc, title, width: 1280, height: 800 };
}

describe('Module 2: redaction & OCR cleanup', () => {
  it('masks common credential shapes', () => {
    const raw = 'key sk-abcdefghijklmnop token ghp_ABCDEFGHIJKLMNOPQRSTUVWX and Bearer abcdefghijklmnop';
    const out = redactSecrets(raw);
    expect(out).not.toContain('sk-abcdefghijklmnop');
    expect(out).not.toContain('ghp_ABCDEFGHIJKLMNOPQRSTUVWX');
    expect(out).not.toContain('abcdefghijklmnop');
    expect(out).toContain('[redacted]');
  });

  it('removes gaps OCR inserts between CJK characters but keeps them between words', () => {
    expect(normalizeOcrText('论 文\nAnt1grawty  Workspace')).toBe('论文\nAnt1grawty Workspace');
  });

  it('parses privacy keywords and matches them case-insensitively against proc and title', () => {
    const keywords = parsePrivacyKeywords(' .env , 密码,1Password ');
    expect(keywords).toEqual(['.env', '密码', '1password']);
    expect(isPrivacyWindow('1Password', 'vault', keywords)).toBe(true);
    expect(isPrivacyWindow('Code', 'edit 密码.txt', keywords)).toBe(true);
    expect(isPrivacyWindow('Code', 'main.ts', keywords)).toBe(false);
  });
});

describe('Module 2: scene classification', () => {
  it('treats editors and terminals as coding', () => {
    const c = cfg();
    expect(classifyWindow(win('Code', 'main.ts - Visual Studio Code'), c)).toBe('coding');
    expect(classifyWindow(win('WindowsTerminal', 'pwsh'), c)).toBe('coding');
    expect(classifyWindow(win('Antigravity', 'workspace'), c)).toBe('coding');
  });

  it('treats a browser only as coding when the page is a debug or lookup page', () => {
    const c = cfg();
    expect(classifyWindow(win('chrome', 'localhost:3000 — 我的项目'), c)).toBe('coding');
    expect(classifyWindow(win('chrome', 'TypeError: x is not a function — Stack Overflow'), c)).toBe('coding');
    expect(classifyWindow(win('chrome', '新闻 - 首页'), c)).toBe('other');
  });

  it('keeps engine editors as coding even when watching games', () => {
    const c = cfg({ watchGames: true });
    expect(classifyWindow(win('Unity', 'MyScene - SampleScene'), c)).toBe('coding');
    expect(classifyWindow(win('steam', 'Steam'), c)).toBe('gaming');
  });

  it('leaves games alone while watchGames is off', () => {
    expect(classifyWindow(win('steam', 'Steam'), cfg({ watchGames: false }))).toBe('other');
  });

  it('marks privacy windows before anything else', () => {
    const c = cfg();
    expect(classifyWindow(win('Code', '.env — 密钥'), c)).toBe('privacy');
    expect(describeScene('privacy')).toContain('隐私');
  });

  it('normalizes window titles into a stable signature', () => {
    expect(titleSignature('● main.ts - Visual Studio Code')).toBe('main.ts');
    expect(titleSignature('  a   b  ')).toBe('a b');
  });
});

describe('Module 2: SidekickTracker', () => {
  const errWin = win('Code', 'TypeError: cannot read property of undefined');

  it('waits for the error title to stay put before firing', () => {
    const tracker = new SidekickTracker({ cfg: cfg() });
    expect(tracker.tick(errWin, 1_000_000)).toBeNull();
    expect(tracker.tick(errWin, 1_000_000 + 2000)).toBeNull(); // 还不够 3 秒
    const event = tracker.tick(errWin, 1_000_000 + 3500);
    expect(event?.kind).toBe('error_detected');
    expect(event?.scene).toBe('coding');
  });

  it('does not repeat the same error within the dedupe window', () => {
    const tracker = new SidekickTracker({ cfg: cfg() });
    tracker.tick(errWin, 1_000_000);
    expect(tracker.tick(errWin, 1_003_500)?.kind).toBe('error_detected');
    expect(tracker.tick(errWin, 1_004_000)).toBeNull();
    expect(tracker.tick(errWin, 1_010_000)).toBeNull();
  });

  it('fires once when the same coding window has been open too long', () => {
    const tracker = new SidekickTracker({ cfg: cfg({ stuckMinutes: 5, watchGames: false }) });
    const plain = win('Code', 'index.ts');
    tracker.tick(plain, 1_000_000);
    expect(tracker.tick(plain, 1_000_000 + 4 * 60_000)).toBeNull();
    const event = tracker.tick(plain, 1_000_000 + 5 * 60_000 + 1000);
    expect(event?.kind).toBe('stuck_on_task');
    expect(tracker.tick(plain, 1_000_000 + 6 * 60_000)).toBeNull();
  });

  it('accumulates coding time and fires the marathon nudge only once', () => {
    // 卡壳阈值抬到 120 分钟，隔开两个触发点，只考察久坐累计
    const tracker = new SidekickTracker({ cfg: cfg({ codingMarathonMinutes: 30, stuckMinutes: 120 }) });
    let t = 1_000_000;
    const idling = win('notepad', '笔记');
    tracker.tick(idling, t);

    let fired: ReturnType<SidekickTracker['tick']> = null;
    for (let i = 0; i < 31 && !fired; i += 1) {
      t += 60_000;
      fired = tracker.tick(win('Code', 'loop.ts'), t);
    }
    expect(fired?.kind).toBe('marathon_coding');
    expect(tracker.tick(win('Code', 'loop.ts'), t + 60_000)).toBeNull();
  });

  it('ignores privacy windows entirely', () => {
    const tracker = new SidekickTracker({ cfg: cfg({ stuckMinutes: 5 }) });
    const vault = win('1Password', '我的保险库');
    tracker.tick(vault, 1_000_000);
    expect(tracker.tick(vault, 1_000_000 + 30 * 60_000)).toBeNull();
  });

  it('treats a long gap as a break instead of counting it as coding', () => {
    const tracker = new SidekickTracker({ cfg: cfg({ codingMarathonMinutes: 30 }) });
    const t0 = 1_000_000;
    tracker.tick(win('Code', 'a.ts'), t0);
    // 隔了 3 小时才再采到一次：这一段不能算进久坐累计
    tracker.tick(win('Code', 'a.ts'), t0 + 3 * 3600_000);
    expect(tracker.accumulatedCodingMs).toBeLessThan(60_000);
  });
});
