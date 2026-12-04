# cortico-world-sidekick

代码 / 游戏的**低频看屏陪玩** World。它自己盯着前台窗口，只在三种时刻轻轻接一句话：报错、卡壳、久坐。

它不是录屏工具：只在前台窗口标题变化时采样，真正抓屏只有三种情况——命中触发点、桌宠主动调用 `sidekick_peek`、面板上点「立即测试看屏」。

## 它怎么看到屏幕

两条路径，都走 Windows 自带能力，不装第三方依赖、不上传任何东西：

| 路径 | 实现 | 代价（本机实测） |
|---|---|---|
| 常驻采样 | 一个 `powershell.exe` 子进程，每 2 秒 `GetForegroundWindow` + `GetWindowText` | 只取标题与进程名，不抓画面 |
| 按需抓屏 | 一次性 `powershell.exe`：截前台窗口 → 按窗口宽度放大（≤1280 用 2x，≤1920 用 1.5x）→ `Windows.Media.Ocr` 离线识字；JPEG 另缩到宽 1280 | 全流程约 1.5 秒（含 PowerShell 启动） |

识字结果会先过一遍脱敏（`sk-*`、`ghp_*`、`AIza*`、JWT、`Bearer`、`password=…` 等），再进上下文。

小字必须放大才认得出来：同一窗口实测 1x 把「小黑盒」认成「小嶼」、把「猫是捡来的吧」认成「淦来巴」，2x 后两句都对了。所以截图先按原尺寸截，JPEG 与 OCR 各拿一份去做不同缩放。

## 三种时刻

| 事件 | 条件 | 需要抓屏 |
|---|---|---|
| `error_detected` | 标题出现 error / exception / traceback / 报错 / 未响应等，且稳定 3 秒、同一标题 10 分钟内不重复 | 是 |
| `stuck_on_task` | 同一窗口停留达到 `stuckMinutes`（默认 15 分钟）仍没换过 | 是 |
| `marathon_coding` | 累计写代码时间达到 `codingMarathonMinutes`（默认 90 分钟），中间断超 10 分钟则重算 | 否 |

两条防碎嘴的闸：`cooldownSec`（默认 180 秒，两次主动搭话的最小间隔）与 `sidekick_mute` 的免打扰窗口。冷却或免打扰命中时，这一条**直接丢弃**而不是排队补发——报错和卡壳过时不候。

## 图片给谁看

`captureMode` 决定抓拍结果怎么送进上下文：

- `ocr+image`（默认）：同时给 OCR 文本与压缩 JPEG。纯文本模型只会收到 `fallbackText` 里的文字，多模态模型才会额外收到原图——同一个配置两边都能跑。
- `ocr-only`：只给文字，不生成图片。
- `title-only`：完全不抓屏，只用窗口标题。

## 隐私

进程名或标题命中 `privacyKeywords`（默认含 `.env`、`secret`、`password`、`1password`、`bitwarden`、`登录`、`无痕`、`incognito` 等）时，**不抓屏、不识字**，只留一句「已拦截」。抓拍返回后会再用真实窗口判一次，因为抓拍瞬间前台可能已经换了。

## 工具

| 工具 | 标签 | 作用 |
|---|---|---|
| `sidekick_now` | read | 读当前前台、场景、停留与累计时长、最近 5 条观察。不抓屏 |
| `sidekick_peek` | read | 真抓一次屏并识字，返回文字（可选附截图）。隐私窗口拒绝 |
| `sidekick_mute` | act | 暂停主动搭话，`minutes` 默认 30，`0` 立即恢复 |

## 平台要求

只支持 **Windows**：抓屏与识图走 `Windows.Media.Ocr`（WinRT），前台采样走 `GetForegroundWindow` / `GetWindowText`。两条路径都由系统自带能力完成，不装第三方依赖、不上传任何画面。

`package.json` 里刻意没有写 `os` 字段——Cortico 的 manifest 校验不读它，写了反而会让非 Windows 平台的安装直接报 `EBADPLATFORM`。

## 安装

从 GitHub 源码安装：

```powershell
cd "$env:LOCALAPPDATA\Programs\Coopanion\data\extensions"
git clone https://github.com/TheEarlyWinter/cortico-world-sidekick.git
pnpm add -w "link:./cortico-world-sidekick" --store-dir "$env:LOCALAPPDATA\Programs\Coopanion\data\pnpm\store\v11"
```

装完**重启 Coopanion 进程**才生效。卸载：

```powershell
cd "$env:LOCALAPPDATA\Programs\Coopanion\data\extensions"
pnpm remove cortico-world-sidekick
```

## 开发

```powershell
pnpm install
pnpm run check:publish   # build + describe + typecheck + test
```

`describe.json` 由 `pnpm run describe` 从定义导出，`tests/manifest.test.ts` 用 `checkDescribe` 守住与定义的一致性，改了 `tools.ts` 或 `ENV_PROMPT.md` 忘了更新就会红。

改完源码仍需重启 Coopanion；`link:` 安装不会热更。

## 与其它 World 的关系

工具名统一 `sidekick_` 前缀，与 `fish_*`、`pet_*`、`gaming_*` 不冲突。`watchGames` 默认关闭，避免和已装的游戏陪玩 World 重复提醒。
