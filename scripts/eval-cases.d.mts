export const KINDS: string[];
export const CHECK_KEYS: string[];
export const INPUT_KEYS: string[];
export const TOOL_CHOICES: string[];
export const ROUTES: string[];
export function allowedHost(host: string): boolean;
export function validateDataset(dataset: unknown): string[];
export function countByKind(dataset: { cases: Array<{ kind: string }> }): Record<string, number>;
