# Changelog

## 0.1.0

首个可用版本。

- 常驻前台窗口采集（单进程 PowerShell，2 秒一采样，意外退出最多重启 3 次）。
- 三类低频主动事件：`error_detected`、`stuck_on_task`、`marathon_coding`，带冷却与免打扰闸门。
- 按需抓屏 + Windows.Media.Ocr 离线识字；实测本机全流程约 0.7 秒。
- 三种抓屏方式：`ocr+image` / `ocr-only` / `title-only`；图片通过 `BlobInput.fallbackText` 双模投递，纯文本模型只收文字。
- 隐私窗口拦截（进程名 / 标题关键词），抓拍后二次校验。
- 屏幕文字与窗口标题统一脱敏（`sk-*`、`ghp_*`、`AIza*`、JWT、`Bearer`、`password=` 等）。
- 工具：`sidekick_now` / `sidekick_peek` / `sidekick_mute`。
- WebUI 单页面板：实时状态、一键抓屏预览、一键免打扰。
