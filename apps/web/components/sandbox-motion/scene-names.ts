// The scene names alone, so the remark plugin (lib/remark-sandbox-motion.ts) can check a fence without importing
// the scenes' React and CSS into the MDX compiler.
export const SCENES = ['create', 'stop', 'fork', 'clone', 'archive', 'wake', 'volume', 'isolate'] as const;
export type SceneName = (typeof SCENES)[number];
