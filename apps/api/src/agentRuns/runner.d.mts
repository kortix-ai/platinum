type Native = any;
type Normalized = Record<string, any>;
export function claudeEvents(e: Native): Normalized[];
export function codexEvents(method: string, params: Native): Normalized[];
export function piEvents(e: Native): Normalized[];
export function opencodeEvents(e: Native, seen: Set<string>, roles: Map<string, string>): Normalized[];
