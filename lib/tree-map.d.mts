/**
 * Hand-written types for lib/tree-map.mjs.
 *
 * The implementation is plain ESM because the MCP server runs it directly under
 * node with no build step; this file lets the TypeScript plugin import the same
 * module without a compiler hop. Keep the two in sync.
 */

export const DEV: string
export const STALE_MS: number
export const WATCHDOG_STALE_MS: number
export const MAX_DEPTH: number
export const BIG_DIR: number
export const FILE_CAP: number
export const DIRNAME_CAP: number
export const SLICE_BUDGET: number
export const MD_BUDGET: number

export type Watchdog = {
  tick_at: string | null
  pid: number | null
  age_seconds: number | null
  alive: boolean
}

export type Status = {
  root: string
  ok: boolean
  stale: boolean
  generated: string | null
  age_seconds: number | null
  stale_after_seconds: number
  slices: number
  last_scan_at: string | null
  last_scan_ms: number | null
  last_scan_reason: string | null
  consecutive_failures: number
  watchdog: Watchdog | null
  message: string
}

export type RegenerateResult = Status & {
  scan_ok: boolean
  error: string | null
  duration_ms: number
}

export type Paths = {
  root: string
  dev: string
  tree: string
  md: string
  health: string
  watchdog: string
  stamp: string
  lock: string
  reports: string
  runs: string
  shots: string
  continuance: string
  directive: string
  gitignore: string
}

export function paths(root: string): Paths
export function stamp(d: Date): string
export function now(): string
export function parseStamp(s: string): number | null
export function oneLine(s: string): string
export function slug(s: string): string
export function exists(p: string): Promise<boolean>
export function loudError(err: unknown, phase: string, system: string): string
export function writeAtomic(target: string, content: string): Promise<void>
export function writeIfAbsent(target: string, content: string): Promise<void>
export function ensureInfoExclude(gitDir: string): Promise<boolean>
export const execFileAsync: (
  file: string,
  args: string[],
  opts?: { timeout?: number; maxBuffer?: number },
) => Promise<{ stdout: string; stderr: string }>

export function generateTree(root: string): Promise<string>
export function generateMd(root: string): Promise<string>
export function readStatus(root: string): Promise<Status>
export function writeHealth(root: string): Promise<Record<string, unknown>>
export function writeWatchdog(root: string): Promise<void>
export function regenerate(root: string, opts?: { reason?: string }): Promise<RegenerateResult>
