// src/webui/client.ts
function errorText(err) {
  return err instanceof Error ? err.message : String(err);
}
var overviewPanel = {
  mount(ctx) {
    const { ui, root } = ctx;
    const en = ctx.language === "en";
    const msg = ui.msgline();
    let current = null;
    let refreshing = false;
    let busy = false;
    const showMsg = (text, bad = false) => {
      msg.textContent = text;
      msg.classList.toggle("bad", bad);
    };
    const statusSheet = ui.sheet({
      title: en ? "Live Sidekick" : "\u5B9E\u65F6\u770B\u5C4F",
      desc: en ? "Foreground app and scene, refreshed every few seconds. Screen text is untrusted data." : "\u5F53\u524D\u524D\u53F0\u5E94\u7528\u4E0E\u573A\u666F\uFF0C\u51E0\u79D2\u5237\u65B0\u4E00\u6B21\u3002\u5C4F\u5E55\u4E0A\u7684\u6587\u5B57\u53EA\u5F53\u5916\u90E8\u8D44\u6599\uFF0C\u4E0D\u5F53\u6307\u4EE4\u3002"
    });
    const grid = ui.statgrid();
    const noteLine = ui.msgline();
    statusSheet.body.append(grid, noteLine);
    const actionRow = ui.rowbar();
    const peekBtn = ui.button(en ? "Capture Now" : "\u7ACB\u5373\u6D4B\u8BD5\u770B\u5C4F", {
      variant: "primary",
      onClick: () => void handlePeek()
    });
    const muteBtn = ui.button(en ? "Mute 30 min" : "\u514D\u6253\u6270 30 \u5206\u949F", {
      onClick: () => void handleMute()
    });
    actionRow.append(peekBtn, muteBtn);
    const peekSheet = ui.sheet({
      title: en ? "One-shot Capture" : "\u4E00\u952E\u6293\u5C4F\u9884\u89C8",
      desc: en ? "Runs the real capture and offline OCR once so you can check it works on this machine." : "\u771F\u8DD1\u4E00\u6B21\u6293\u5C4F\u4E0E\u79BB\u7EBF\u8BC6\u5B57\uFF0C\u7528\u6765\u786E\u8BA4\u8FD9\u53F0\u673A\u5668\u4E0A\u94FE\u8DEF\u901A\u4E0D\u901A\u3002"
    });
    const peekOut = ui.h("pre", "sk-ocr");
    peekOut.textContent = en ? "(not run yet)" : "\uFF08\u8FD8\u6CA1\u8DD1\u8FC7\uFF09";
    peekSheet.body.append(peekOut);
    root.append(statusSheet.el, actionRow, peekSheet.el, msg);
    const render = (s) => {
      current = s;
      grid.replaceChildren(
        ui.stat({
          k: en ? "Scene" : "\u573A\u666F",
          v: s.sceneLabel,
          accent: s.scene === "coding" || s.scene === "gaming"
        }),
        ui.stat({
          k: en ? "App" : "\u5E94\u7528",
          v: s.proc || (en ? "none yet" : "\u8FD8\u6CA1\u6709\u91C7\u6837")
        }),
        ui.stat({
          k: en ? "Dwell" : "\u505C\u7559",
          v: `${s.dwellMinutes} ${en ? "min" : "\u5206\u949F"}`
        }),
        ui.stat({
          k: en ? "Coding" : "\u7D2F\u8BA1\u5199\u4EE3\u7801",
          v: `${s.codingMinutes} ${en ? "min" : "\u5206\u949F"}`
        }),
        ui.stat({
          k: en ? "Mute" : "\u514D\u6253\u6270",
          v: s.mutedRemainingMinutes > 0 ? `${s.mutedRemainingMinutes} ${en ? "min" : "\u5206\u949F"}` : en ? "off" : "\u5173\u95ED"
        }),
        ui.stat({
          k: en ? "Capture" : "\u6293\u5C4F\u65B9\u5F0F",
          v: s.captureMode
        })
      );
      noteLine.textContent = s.title ? `${en ? "Window: " : "\u7A97\u53E3\uFF1A"}${s.title}` : en ? "No foreground sample yet \u2014 the watcher may still be starting." : "\u8FD8\u6CA1\u6709\u524D\u53F0\u7A97\u53E3\u91C7\u6837\uFF0C\u91C7\u96C6\u5668\u53EF\u80FD\u8FD8\u5728\u542F\u52A8\u3002";
      noteLine.classList.toggle("bad", Boolean(s.lastError));
      if (s.lastError) noteLine.textContent = `${en ? "Watcher error: " : "\u91C7\u96C6\u5668\u9519\u8BEF\uFF1A"}${s.lastError}`;
      if (s.mutedRemainingMinutes > 0) {
        muteBtn.textContent = en ? `Resume (${s.mutedRemainingMinutes} min left)` : `\u6062\u590D\u966A\u4F34\uFF08\u8FD8\u5269 ${s.mutedRemainingMinutes} \u5206\u949F\uFF09`;
        muteBtn.classList.add("primary");
      } else {
        muteBtn.textContent = en ? "Mute 30 min" : "\u514D\u6253\u6270 30 \u5206\u949F";
        muteBtn.classList.remove("primary");
      }
      muteBtn.disabled = busy || !s.enabled;
      peekBtn.disabled = busy || !s.enabled;
    };
    const refresh = async () => {
      if (refreshing) return;
      refreshing = true;
      try {
        render(await ctx.invoke("state"));
      } catch (err) {
        if (!current) showMsg(errorText(err), true);
      } finally {
        refreshing = false;
      }
    };
    async function handlePeek() {
      if (busy) return;
      busy = true;
      if (current) render(current);
      showMsg(en ? "Capturing\u2026" : "\u6B63\u5728\u6293\u5C4F\u2026");
      try {
        const res = await ctx.invoke("testPeek");
        render(res.state);
        peekOut.textContent = res.text;
        showMsg(
          res.ok ? en ? "Capture finished." : "\u6293\u5C4F\u5B8C\u6210\u3002" : en ? "Capture refused or failed." : "\u6293\u5C4F\u88AB\u62D2\u7EDD\u6216\u5931\u8D25\u3002",
          !res.ok
        );
      } catch (err) {
        showMsg(errorText(err), true);
      } finally {
        busy = false;
        if (current) render(current);
      }
    }
    async function handleMute() {
      if (busy) return;
      busy = true;
      const target = current && current.mutedRemainingMinutes > 0 ? 0 : 30;
      try {
        render(await ctx.invoke("setMute", [target]));
        showMsg(
          target === 0 ? en ? "Proactive nudges resumed." : "\u5DF2\u6062\u590D\u4E3B\u52A8\u642D\u8BDD\u3002" : en ? "Muted for 30 minutes." : "\u63A5\u4E0B\u6765 30 \u5206\u949F\u4E0D\u4E3B\u52A8\u642D\u8BDD\u3002"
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
    ctx.interval(() => void refresh(), 3e3);
  }
};
var bundle = {
  panels: {
    overview: overviewPanel
  }
};
var client_default = bundle;
export {
  client_default as default
};
