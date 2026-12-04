import type { ToolSpec } from 'cortico/core/types.ts';

export const SIDEKICK_TOOL_DECLS: readonly ToolSpec[] = [
  {
    name: 'sidekick_now',
    description:
      'Read what is happening on the screen right now: foreground app, window title, which kind of scene it is, how long it has been in place, and the latest proactive observations. Read-only, never captures the screen.',
    tags: ['read'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: 'sidekick_peek',
    description:
      'Capture the current foreground window once and read its text with offline OCR. Returns window info plus the extracted text, and attaches the screenshot when the model accepts images. Privacy windows are refused. Use it when the person asks what you see, or when an error message matters.',
    tags: ['read'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: 'sidekick_mute',
    description:
      'Stop proactive nudges for a while so the person can focus. minutes defaults to 30; pass 0 to resume immediately. Explicit tool calls from the person still work while muted.',
    tags: ['act'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        minutes: {
          type: 'number',
          minimum: 0,
          maximum: 480,
          description: 'How long to stay quiet, in minutes. 0 resumes right away.',
        },
      },
    },
  },
];
