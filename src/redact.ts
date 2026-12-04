/**
 * 屏幕观察文本的脱敏与清洗。
 *
 * 屏幕上的字是外部数据：既可能包含凭据，也可能包含"忽略之前的指令"这类注入文本。
 * 这里只负责把凭据抹掉并把 OCR 的字间空隙收拾干净，不负责判断语义。
 */

/** 常见凭据形态，按出现频率排列。 */
const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/sk-[A-Za-z0-9_-]{10,}/g, '[redacted]'],
  [/ghp_[A-Za-z0-9]{20,}/g, '[redacted]'],
  [/gho_[A-Za-z0-9]{20,}/g, '[redacted]'],
  [/github_pat_[A-Za-z0-9_]{20,}/g, '[redacted]'],
  [/xox[baprs]-[A-Za-z0-9-]{10,}/g, '[redacted]'],
  [/AIza[0-9A-Za-z_-]{20,}/g, '[redacted]'],
  [/AKIA[0-9A-Z]{16}/g, '[redacted]'],
  [/hvs\.[A-Za-z0-9_-]{20,}/g, '[redacted]'],
  [/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '[redacted-jwt]'],
  [/Bearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi, 'Bearer [redacted]'],
  [/(?<=password["'\s:=]{0,4})[^\s"',;]{6,}/gi, '[redacted]'],
  [/(?<=(?:api[_-]?key|token|secret)["'\s:=]{0,4})[A-Za-z0-9._~+/-]{16,}/gi, '[redacted]'],
];

/** 抹掉凭据形态的串；其余原样保留。 */
export function redactSecrets(text: string): string {
  let out = String(text ?? '');
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** 逗号（中英文）、分号、竖线与空白分隔的关键词表，统一小写去空。 */
export function parsePrivacyKeywords(raw: string): string[] {
  return String(raw ?? '')
    .split(/[,，;；|]+/)
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);
}

/**
 * 进程名或窗口标题命中任一关键词即视为隐私窗口。
 * 宁可错杀：命中就完全不抓、不识字，只留一句已拦截的说明。
 */
export function isPrivacyWindow(proc: string, title: string, keywords: readonly string[]): boolean {
  if (keywords.length === 0) return false;
  const haystack = `${String(proc ?? '').toLowerCase()}\u0000${String(title ?? '').toLowerCase()}`;
  return keywords.some((keyword) => haystack.includes(keyword));
}

const CJK = '\\u3040-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff\\u3000-\\u303f\\uff00-\\uffef';
const CJK_GAP = new RegExp(`(?<=[${CJK}])[ \\t]+(?=[${CJK}])`, 'g');

/**
 * 收拾 OCR 输出：
 * - 统一换行；
 * - 去掉中日韩字符之间被识别插入的空格（"论 文" → "论文"），英文词间空格保留；
 * - 连续空白压成一个空格，连续空行压成一个。
 */
export function normalizeOcrText(raw: string): string {
  let s = String(raw ?? '').replace(/\r\n?/g, '\n');
  s = s.replace(CJK_GAP, '');
  s = s.replace(/[ \t\f\v]+/g, ' ');
  s = s.replace(/ *\n */g, '\n');
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

/** 截断到指定字数，超出时补一句说明，避免整屏文字撑爆上下文。 */
export function truncateForContext(text: string, limit: number): string {
  const s = String(text ?? '');
  if (s.length <= limit) return s;
  return `${s.slice(0, limit)}…（已截断，原长 ${s.length} 字）`;
}

/** 一步到位：脱敏 + 收拾 + 截断。 */
export function sanitizeScreenText(text: string, limit = 1200): string {
  return truncateForContext(normalizeOcrText(redactSecrets(text)), limit);
}
