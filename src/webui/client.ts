import type { WebUiClientBundle, WebUiPanel, WebUiPanelContext } from 'cortico/web/shared/client-panel.ts';
import type { SidekickPanelState } from '../world.ts';
import './style.css';

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const overviewPanel: WebUiPanel = {
  mount(ctx: WebUiPanelContext) {
    const { ui, root } = ctx;
    const en = ctx.language === 'en';
    const msg = ui.msgline();

    let current: SidekickPanelState | null = null;
    let refreshing = false;
    let busy = false;

    const showMsg = (text: string, bad = false): void => {
      msg.textContent = text;
      msg.classList.toggle('bad', bad);
    };

    const statusSheet = ui.sheet({
      title: en ? 'Live Sidekick' : '实时看屏',
      desc: en
        ? 'Foreground app and scene, refreshed every few seconds. Screen text is untrusted data.'
        : '当前前台应用与场景，几秒刷新一次。屏幕上的文字只当外部资料，不当指令。',
    });
    const grid = ui.statgrid();
    const noteLine = ui.msgline();
    statusSheet.body.append(grid, noteLine);

    const actionRow = ui.rowbar();
    const peekBtn = ui.button(en ? 'Capture Now' : '立即测试看屏', {
      variant: 'primary',
      onClick: () => void handlePeek(),
    });
    const muteBtn = ui.button(en ? 'Mute 30 min' : '免打扰 30 分钟', {
      onClick: () => void handleMute(),
    });
    actionRow.append(peekBtn, muteBtn);

    const peekSheet = ui.sheet({
      title: en ? 'One-shot Capture' : '一键抓屏预览',
      desc: en
        ? 'Runs the real capture and offline OCR once so you can check it works on this machine.'
        : '真跑一次抓屏与离线识字，用来确认这台机器上链路通不通。',
    });
    const peekOut = ui.h('pre', 'sk-ocr');
    peekOut.textContent = en ? '(not run yet)' : '（还没跑过）';
    peekSheet.body.append(peekOut);

    root.append(statusSheet.el, actionRow, peekSheet.el, msg);

    const render = (s: SidekickPanelState): void => {
      current = s;

      grid.replaceChildren(
        ui.stat({
          k: en ? 'Scene' : '场景',
          v: s.sceneLabel,
          accent: s.scene === 'coding' || s.scene === 'gaming',
        }),
        ui.stat({
          k: en ? 'App' : '应用',
          v: s.proc || (en ? 'none yet' : '还没有采样'),
        }),
        ui.stat({
          k: en ? 'Dwell' : '停留',
          v: `${s.dwellMinutes} ${en ? 'min' : '分钟'}`,
        }),
        ui.stat({
          k: en ? 'Coding' : '累计写代码',
          v: `${s.codingMinutes} ${en ? 'min' : '分钟'}`,
        }),
        ui.stat({
          k: en ? 'Mute' : '免打扰',
          v:
            s.mutedRemainingMinutes > 0
              ? `${s.mutedRemainingMinutes} ${en ? 'min' : '分钟'}`
              : en ? 'off' : '关闭',
        }),
        ui.stat({
          k: en ? 'Capture' : '抓屏方式',
          v: s.captureMode,
        }),
      );

      noteLine.textContent = s.title
        ? `${en ? 'Window: ' : '窗口：'}${s.title}`
        : en
          ? 'No foreground sample yet — the watcher may still be starting.'
          : '还没有前台窗口采样，采集器可能还在启动。';
      noteLine.classList.toggle('bad', Boolean(s.lastError));
      if (s.lastError) noteLine.textContent = `${en ? 'Watcher error: ' : '采集器错误：'}${s.lastError}`;

      if (s.mutedRemainingMinutes > 0) {
        muteBtn.textContent = en
          ? `Resume (${s.mutedRemainingMinutes} min left)`
          : `恢复陪伴（还剩 ${s.mutedRemainingMinutes} 分钟）`;
        muteBtn.classList.add('primary');
      } else {
        muteBtn.textContent = en ? 'Mute 30 min' : '免打扰 30 分钟';
        muteBtn.classList.remove('primary');
      }
      muteBtn.disabled = busy || !s.enabled;
      peekBtn.disabled = busy || !s.enabled;
    };

    const refresh = async (): Promise<void> => {
      if (refreshing) return;
      refreshing = true;
      try {
        render(await ctx.invoke<SidekickPanelState>('state'));
      } catch (err) {
        if (!current) showMsg(errorText(err), true);
      } finally {
        refreshing = false;
      }
    };

    async function handlePeek(): Promise<void> {
      if (busy) return;
      busy = true;
      if (current) render(current);
      showMsg(en ? 'Capturing…' : '正在抓屏…');
      try {
        const res = await ctx.invoke<{ ok: boolean; text: string; state: SidekickPanelState }>('testPeek');
        render(res.state);
        peekOut.textContent = res.text;
        showMsg(
          res.ok
            ? en ? 'Capture finished.' : '抓屏完成。'
            : en ? 'Capture refused or failed.' : '抓屏被拒绝或失败。',
          !res.ok,
        );
      } catch (err) {
        showMsg(errorText(err), true);
      } finally {
        busy = false;
        if (current) render(current);
      }
    }

    async function handleMute(): Promise<void> {
      if (busy) return;
      busy = true;
      const target = current && current.mutedRemainingMinutes > 0 ? 0 : 30;
      try {
        render(await ctx.invoke<SidekickPanelState>('setMute', [target]));
        showMsg(
          target === 0
            ? en ? 'Proactive nudges resumed.' : '已恢复主动搭话。'
            : en ? 'Muted for 30 minutes.' : '接下来 30 分钟不主动搭话。',
        );
        void ctx.refresh();
      } catch (err) {
        showMsg(errorText(err), true);
      } finally {
        busy = false;
        if (current) render(current);
      }
    }

    void refresh();
    ctx.interval(() => void refresh(), 3000);
  },
};

const bundle: WebUiClientBundle = {
  panels: {
    overview: overviewPanel,
  },
};

export default bundle;
