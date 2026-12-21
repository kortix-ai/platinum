export const TOOL_OUTPUT: string;
export function startFakeModel(o?: { port?: number; toolSeconds?: number; refuse?: boolean; log?: ((...a: any[]) => void) | null }): Promise<{ url: string; keys: Set<string>; close(): Promise<void> }>;
