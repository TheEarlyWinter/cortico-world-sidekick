/** 包入口：默认导出 `WorldDefinition`，加载器按 `cortico.kind === 'world'` 识别。 */
import { SIDEKICK } from './definition.ts';

export default SIDEKICK;
export { SIDEKICK };
export {
  SIDEKICK_ID,
  SIDEKICK_DEFAULTS,
  CAPTURE_MODES,
  clampCooldownSec,
  clampStuckMinutes,
  clampMarathonMinutes,
  normalizeCaptureMode,
  configGroups,
  type CaptureMode,
  type SidekickConfigSection,
} from './config.ts';
export {
  redactSecrets,
  parsePrivacyKeywords,
  isPrivacyWindow,
  normalizeOcrText,
  truncateForContext,
  sanitizeScreenText,
} from './redact.ts';
export {
  SidekickTracker,
  classifyWindow,
  describeScene,
  titleSignature,
  type Scene,
  type TrackerEvent,
  type TrackerOptions,
} from './classifier.ts';
export {
  ForegroundWatcher,
  parseSampleLine,
  type ForegroundSample,
  type ForegroundWatcherOptions,
  type SpawnLike,
} from './foreground-watcher.ts';
export { peekScreen, parsePeekLine, type PeekOptions, type PeekResult } from './screen-peek.ts';
export { SIDEKICK_TOOL_DECLS } from './tools.ts';
export {
  SidekickWorld,
  createSidekickWorld,
  MOMENT_EVENT,
  SNAPSHOT_EVENT,
  ENV_PROMPT_FILE,
  type SidekickPanelState,
  type SidekickRecentItem,
  type SidekickWorldOptions,
} from './world.ts';
