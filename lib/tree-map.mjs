/**
 * tree-map.mjs — ONE implementation of the repo/doc map, shared by two callers:
 *
 *   1. plugin/dev-workspace.ts   the background watchdog (the "running process")
 *   2. mcp/tree-map-mcp.mjs      the on-demand MCP server the models call
 *
 * They must never drift, so neither owns a copy. Both import this file. All
 * writes go through writeAtomic(), and every scan — whichever caller started it
 * — takes dev/.tree.lock, so two scans never interleave.
 *
 * Freshness is a property of the FILES, not of a process's memory:
 *   - TREE-FILE.md carries `generated: <local stamp>` as its 3rd line.
 *   - dev/.tree-scan-stamp is JSON { at, iso, reason, ms, ok, failures }.
 *   - dev/.tree-health.json is DERIVED from those two and is written by
 *     whoever scanned last, so the watchdog and the MCP always agree.
 *   - dev/.tree-watchdog.json is written only by the plugin, so "the map is
 *     stale" and "the watchdog is dead" stay distinguishable.
 *
 * STALE_MS is the contract the agents are told about: older than five minutes
 * is stale and may be refreshed.
 */

import { execFile } from "node:child_process"
import { promises as fs } from "node:fs"
import path from "node:path"

export const DEV = "dev"
export const STALE_MS = 5 * 60_000
export const WATCHDOG_STALE_MS = 3 * 60_000

export const MAX_DEPTH = 3
export const BIG_DIR = 80
export const FILE_CAP = 24
export const DIRNAME_CAP = 14
export const SLICE_BUDGET = 1200
export const MD_BUDGET = 500

const SKIP_DIRS = new Set(["node_modules", "target", "dist"])
const GIT_TIMEOUT = 20_000

/* ------------------------------------------------------------- utilities */

const fmt = (n) => n.toLocaleString("en-US")
const pad = (x) => String(x).padStart(2, "0")

export const stamp = (d) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} local`

export const now = () => stamp(new Date())

/** Reverse `stamp()` exactly, in LOCAL time. Returns null when unparseable. */
export function parseStamp(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(String(s || "").trim())
  if (!m) return null
  const [, y, mo, d, h, mi, se] = m
  const t = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(se)).getTime()
  return Number.isFinite(t) ? t : null
}

export const oneLine = (s) => s.replace(/\s+/g, " ").trim()

export const slug = (s) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "root"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export function paths(root) {
  const dev = path.join(root, DEV)
  return {
    root,
    dev,
    tree: path.join(dev, "TREE-FILE.md"),
    md: path.join(dev, "TREE-MD.md"),
    health: path.join(dev, ".tree-health.json"),
    watchdog: path.join(dev, ".tree-watchdog.json"),
    stamp: path.join(dev, ".tree-scan-stamp"),
    lock: path.join(dev, ".tree.lock"),
    reports: path.join(dev, "reports"),
    runs: path.join(dev, "runs"),
    shots: path.join(dev, "shots"),
    continuance: path.join(dev, "SESSIONCONTINUANCE.md"),
    directive: path.join(dev, "directive.md"),
    gitignore: path.join(dev, ".gitignore"),
  }
}

export const execFileAsync = (file, args, opts = {}) =>
  new Promise((resolve, reject) => {
    const child = execFile(file, args, { encoding: "utf8", ...opts }, (err, stdout, stderr) => {
      if (err) reject(err)
      else resolve({ stdout, stderr })
    })
    child.unref()
  })

export async function exists(p) {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

export function loudError(err, phase, system) {
  const detail = err instanceof Error ? `${err.message}\n${err.stack ?? ""}` : String(err)
  return (
    [
      `WARNING - ${system} IS DOWN. IF YOU ARE READING THIS AND YOU ARE MID DIRECTIVE - STOP AND ESCALATE IMMEDIATELY - DO NO FURTHER WORK UNTIL THIS IS RESOLVED: ${phase} — ${oneLine(detail)}`,
      "",
      detail,
      "",
      `detected at: ${now()}`,
      "generator: lib/tree-map.mjs (shared by the dev-workspace plugin and the devtree MCP server)",
      "recovery: call the devtree_refresh MCP tool; if it fails, restart opencode, then re-check this file. If it is still not rebuilt, escalate.",
    ].join("\n") + "\n"
  )
}

export async function writeAtomic(target, content) {
  await fs.mkdir(path.dirname(target), { recursive: true })
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
  await fs.writeFile(tmp, content)
  await fs.rename(tmp, target)
}

export async function writeIfAbsent(target, content) {
  if (await exists(target)) return
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.writeFile(target, content)
}

const INFO_EXCLUDE_BEGIN = "# --- opencode INFO.md (managed) ---"
const INFO_EXCLUDE_END = "# --- end opencode INFO.md (managed) ---"

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/**
 * Ensure a clone's local .git/info/exclude ignores INFO.md at every level.
 *
 * INFO.md is local devops tooling and must never be staged. The managed block
 * is per-clone, idempotent, and leaves the worktree's tracked .gitignore
 * untouched. Worktrees are handled by asking git for the real exclude path.
 */
export async function ensureInfoExclude(gitDir) {
  let excludePath
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", gitDir, "rev-parse", "--git-path", "info/exclude"],
      { timeout: GIT_TIMEOUT },
    )
    excludePath = path.resolve(gitDir, stdout.trim())
  } catch {
    return false
  }

  let current = ""
  try {
    current = await fs.readFile(excludePath, "utf8")
  } catch {
    current = ""
  }

  const block = [INFO_EXCLUDE_BEGIN, "INFO.md", INFO_EXCLUDE_END].join("\n")
  const re = new RegExp(`${escapeRe(INFO_EXCLUDE_BEGIN)}[\\s\\S]*?${escapeRe(INFO_EXCLUDE_END)}`)
  let next
  if (re.test(current)) {
    next = current.replace(re, block)
    if (next === current) return false
  } else {
    const sep = current.length === 0 ? "" : current.endsWith("\n") ? "\n" : "\n\n"
    next = `${current}${sep}${block}\n`
  }
  await writeAtomic(excludePath, next)
  return true
}

/** Names must stay unique even when slugs collide (docs/foo vs docs-foo). */
function allocator() {
  const used = new Set()
  return (base) => {
    if (!used.has(base)) {
      used.add(base)
      return base
    }
    const stem = base.replace(/\.md$/, "")
    let i = 2
    while (used.has(`${stem}-${i}.md`)) i++
    const name = `${stem}-${i}.md`
    used.add(name)
    return name
  }
}

/* ------------------------------------------------------------------ scan */

async function listUnits(root) {
  if (await exists(path.join(root, ".git"))) {
    return {
      rootIsRepo: true,
      units: [{ name: path.basename(root), dir: root, isRepo: true }],
      others: [],
      rootFiles: [],
    }
  }

  const entries = await fs.readdir(root, { withFileTypes: true })
  const units = []
  const others = []
  const rootFiles = []

  for (const e of entries) {
    if (e.name.startsWith(".")) continue
    if (e.name === DEV) continue // never describe our own state
    const full = path.join(root, e.name)
    if (e.isDirectory()) {
      const isRepo = await exists(path.join(full, ".git"))
      if (isRepo) units.push({ name: e.name, dir: full, isRepo: true })
      else others.push(e.name)
    } else if (e.isFile()) {
      rootFiles.push(e.name)
    }
  }
  units.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  others.sort()
  rootFiles.sort()
  return { rootIsRepo: false, units, others, rootFiles }
}

async function trackedFiles(dir) {
  const { stdout } = await execFileAsync(
    "git",
    ["-C", dir, "ls-files", "--cached", "--others", "--exclude-standard", "--deduplicate"],
    { timeout: GIT_TIMEOUT, maxBuffer: 64 * 1024 * 1024 },
  )
  return stdout
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean)
}

/**
 * Our own state lives in dev/ and must never appear in the map — the map
 * describes the repository, not itself. Match only the artifacts this system
 * owns, so a real `dev/` source directory still shows up.
 */
const OWN_STATE =
  /^(?:\.tree|TREE-FILE|TREE-MD)|^(?:reports|runs|shots)\/|^(?:SESSIONCONTINUANCE\.md|directive\.md|\.gitignore)$/

function isOwnState(rel) {
  if (rel !== DEV && !rel.startsWith(`${DEV}/`)) return false
  if (rel === DEV) return true
  return OWN_STATE.test(rel.slice(DEV.length + 1))
}

const visible = (files) => files.filter((f) => !isOwnState(f))

/* ---------------------------------------------------------------- render */

function newNode() {
  return { dirs: new Map(), files: new Set(), total: 0 }
}

function buildTree(pathsIn) {
  const root = newNode()
  for (const p of pathsIn) {
    const parts = p.split("/").filter(Boolean)
    if (!parts.length) continue
    let cur = root
    for (let i = 0; i < parts.length - 1; i++) {
      let next = cur.dirs.get(parts[i])
      if (!next) {
        next = newNode()
        cur.dirs.set(parts[i], next)
      }
      cur = next
    }
    cur.files.add(parts[parts.length - 1])
  }
  const total = (n) => {
    n.total = n.files.size
    for (const c of n.dirs.values()) n.total += total(c)
    return n.total
  }
  total(root)
  return root
}

const sortedDirEntries = (n) => [...n.dirs.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
const sortedDirNames = (n) => [...n.dirs.keys()].sort()
const sortedFiles = (n) => [...n.files].sort()

/**
 * Entries for one node. A node larger than BIG_DIR keeps its OWN file names
 * (capped) and summarizes its subdirectories instead of expanding them. This
 * is the fix for the flat-directory cliff: 100 files in one directory used to
 * render as "(100 files)" with no names at all, which is exactly the case a
 * planner needs to slice by file.
 */
function entriesFor(node, summarizeDirs) {
  const out = []
  if (!summarizeDirs) {
    for (const [name, child] of sortedDirEntries(node)) out.push({ label: `${name}/`, child })
  }
  const files = sortedFiles(node)
  for (const f of files.slice(0, FILE_CAP)) out.push({ label: f })
  if (files.length > FILE_CAP) out.push({ label: `… (+${fmt(files.length - FILE_CAP)} more files)` })
  if (summarizeDirs) {
    const names = sortedDirNames(node)
    if (names.length) {
      const shown = names.slice(0, DIRNAME_CAP).join(", ")
      const more = names.length > DIRNAME_CAP ? `, … (+${names.length - DIRNAME_CAP} dirs)` : ""
      out.push({ label: `… ${names.length} subdirs (not expanded): ${shown}${more}` })
    }
  }
  return out
}

function render(node, depth, prefix) {
  const summarizeDirs = depth > 0 && node.total > BIG_DIR
  const entries = entriesFor(node, summarizeDirs)
  const lines = []
  entries.forEach((e, i) => {
    const last = i === entries.length - 1
    const branch = last ? "└── " : "├── "
    const childPrefix = prefix + (last ? "    " : "│   ")
    if (!e.child) {
      lines.push(prefix + branch + e.label)
      return
    }
    if (depth >= MAX_DEPTH) {
      const names = sortedDirNames(e.child).slice(0, DIRNAME_CAP).join(", ")
      const more = e.child.dirs.size > DIRNAME_CAP ? " …" : ""
      lines.push(`${prefix}${branch}${e.label} (${fmt(e.child.total)} files)${names ? ` — ${names}${more}` : ""}`)
      return
    }
    lines.push(prefix + branch + e.label)
    lines.push(...render(e.child, depth + 1, childPrefix))
  })
  return lines
}

async function dirCount(dir) {
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  let n = 0
  for (const e of entries) {
    if (e.name.startsWith(".") || SKIP_DIRS.has(e.name)) continue
    if (e.isDirectory()) n += await dirCount(path.join(dir, e.name))
    else if (e.isFile()) n++
  }
  return n
}

async function shallowLines(dir, name, isLast, prefix, depth = 0) {
  const branch = isLast ? "└── " : "├── "
  const childPrefix = prefix + (isLast ? "    " : "│   ")
  const n = await dirCount(dir)
  if (depth >= 3) return [`${prefix}${branch}${name}/ (${fmt(n)} files)`]
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return [`${prefix}${branch}${name}/ (${fmt(n)} files)`]
  }
  const children = entries.filter((e) => !e.name.startsWith(".") && !SKIP_DIRS.has(e.name))
  if (children.length > 30) return [`${prefix}${branch}${name}/ (${fmt(n)} files)`]
  const lines = [`${prefix}${branch}${name}/ (${fmt(n)} files)`]
  for (const [i, c] of children.entries()) {
    const last = i === children.length - 1
    if (c.isDirectory()) {
      lines.push(...(await shallowLines(path.join(dir, c.name), c.name, last, childPrefix, depth + 1)))
    } else {
      lines.push(`${childPrefix}${last ? "└── " : "├── "}${c.name}`)
    }
  }
  return lines
}

function bound(lines, budget, hint) {
  if (lines.length <= budget) return { lines, truncated: false }
  const dropped = lines.length - budget
  const kept = lines.slice(0, budget)
  kept.push(`… (${fmt(dropped)} lines omitted — narrow your scope into ${hint})`)
  return { lines: kept, truncated: true }
}

function sliceUnit(unit, files, budget, mk) {
  const whole = render(buildTree(files), 0, "")
  if (whole.length <= budget) {
    return [{ file: mk(unit.name), body: whole.join("\n"), summary: `${fmt(files.length)} files` }]
  }
  const groups = new Map()
  for (const f of files) {
    const key = f.includes("/") ? f.split("/")[0] : "(root files)"
    const arr = groups.get(key)
    if (arr) arr.push(f)
    else groups.set(key, [f])
  }
  const out = []
  for (const key of [...groups.keys()].sort()) {
    const group = groups.get(key)
    let lines = render(buildTree(group), 0, "")
    let summary = `${fmt(group.length)} files`
    if (lines.length > budget) {
      const dropped = lines.length - budget
      lines = lines.slice(0, budget)
      summary += ` · truncated ${fmt(dropped)} lines`
      lines.push(`… (${fmt(dropped)} lines omitted — narrow your scope into this directory)`)
    }
    out.push({ file: mk(`${unit.name}-${key === "(root files)" ? "_root" : key}`), body: lines.join("\n"), summary })
  }
  return out
}

/**
 * Partition documentation rows until every emitted slice fits the budget.
 * A single subdirectory holding thousands of docs is the normal shape of a
 * fixture corpus, so one level of splitting is not enough — this descends by
 * path depth and only truncates at depth 5, where it says so explicitly.
 */
function partitionDocs(entries, depth) {
  if (entries.length <= MD_BUDGET) return [{ label: "", rows: entries.map((e) => e.row) }]
  if (depth > 5) {
    const rows = entries.slice(0, MD_BUDGET).map((e) => e.row)
    rows.push(`… (${fmt(entries.length - MD_BUDGET)} more docs omitted — narrow your scope into this directory)`)
    return [{ label: "", rows }]
  }
  const groups = new Map()
  for (const e of entries) {
    const parts = e.rel.split("/")
    const label = parts.length > depth ? parts.slice(0, depth).join("/") : "(files)"
    const arr = groups.get(label)
    if (arr) arr.push(e)
    else groups.set(label, [e])
  }
  const out = []
  for (const [label, group] of [...groups.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    for (const sub of partitionDocs(group, depth + 1)) {
      out.push({ label: sub.label || label, rows: sub.rows })
    }
  }
  return out
}

/* ------------------------------------------------------------ generators */

export async function generateTree(root) {
  const scan = await listUnits(root)
  const P = paths(root)
  const next = allocator()
  const emissions = []
  let total = 0

  for (const unit of scan.units) {
    const files = visible(await trackedFiles(unit.dir))
    total += files.length
    emissions.push(...sliceUnit(unit, files, SLICE_BUDGET, (n) => next(`TREE-FILE-${slug(n)}.md`)))
  }

  if (!scan.rootIsRepo) {
    if (scan.rootFiles.length) {
      emissions.push({
        file: next("TREE-FILE-workspace-root.md"),
        body: scan.rootFiles.join("\n"),
        summary: "workspace root files",
      })
    }
    for (const name of scan.others) {
      const rendered = await shallowLines(path.join(root, name), name, true, "")
      const bounded = bound(rendered, SLICE_BUDGET, `${name}/`)
      emissions.push({
        file: next(`TREE-FILE-workspace-${slug(name)}.md`),
        body: bounded.lines.join("\n"),
        summary: `${name}/ — non-git workspace dir${bounded.truncated ? " · truncated" : ""}`,
      })
    }
  }

  for (const e of emissions) {
    await writeAtomic(path.join(P.dev, e.file), `${e.body}\n`)
  }

  // Retire slices from a previous scan that this scan no longer produces.
  try {
    const keep = new Set(emissions.map((e) => e.file))
    for (const f of await fs.readdir(P.dev)) {
      if (f.startsWith("TREE-FILE-") && f.endsWith(".md") && !keep.has(f)) {
        await fs.rm(path.join(P.dev, f), { force: true })
      }
    }
  } catch {
    /* a stale slice is harmless; the index no longer points at it */
  }

  return [
    `# ${path.basename(root)} — repo map (structure only — names, never contents)`,
    "",
    `generated: ${now()}`,
    `scope: ${scan.rootIsRepo ? "single repository" : `${fmt(scan.units.length)} git repos`} · ${fmt(total)} tracked files · gitignore-filtered (no build junk)`,
    `purpose: slicing delegates into disjoint file scopes. Contents live in the repo; code semantics belong to the gather tier.`,
    `budget: this index plus slices of ≤${fmt(SLICE_BUDGET)} lines. Read the index, then ONLY the slice(s) your chunk owns.`,
    `refresh: call the \`devtree_refresh\` MCP tool if \`devtree_status\` reports stale (older than 5 minutes).`,
    "",
    "## SLICES",
    "",
    "| slice (relative to this file) | scope | size |",
    "|---|---|---|",
    ...emissions.map(
      (e) => `| \`${e.file}\` | ${e.summary.replace(/\|/g, "/")} | ${fmt(e.body.split("\n").length)} lines |`,
    ),
    "",
  ].join("\n")
}

async function mdStats(file) {
  let content
  try {
    content = await fs.readFile(file, "utf8")
  } catch {
    let missing = false
    try {
      await fs.access(file)
    } catch {
      missing = true
    }
    return { title: null, lines: -1, missing }
  }
  const raw = content.split("\n")
  const lines = raw.length > 0 && raw[raw.length - 1] === "" ? raw.length - 1 : raw.length
  let title = null
  for (const line of raw) {
    const m = line.match(/^\s*#\s+(.+?)\s*$/)
    if (m && m[1].trim()) {
      title = m[1].trim()
      break
    }
  }
  return { title, lines, missing: false }
}

function mdLine(loc, title, lines, missing) {
  const t = title ? oneLine(title) : ""
  const titleStr = t ? `"${t.length > 80 ? t.slice(0, 80) + "…" : t}"` : "(no # heading)"
  const sizeStr = lines < 0 ? (missing ? "(missing on disk)" : "(unreadable)") : `(${fmt(lines)} lines)`
  return `- ${loc}  ${titleStr}  ${sizeStr}`
}

export async function generateMd(root) {
  const scan = await listUnits(root)
  const P = paths(root)
  const next = allocator()
  const emissions = []
  let tracked = 0

  for (const unit of scan.units) {
    const docs = visible(await trackedFiles(unit.dir)).filter((f) => f.toLowerCase().endsWith(".md")).sort()
    if (!docs.length) continue
    tracked += docs.length

    // A single-repo project's paths are already root-relative; a workspace
    // unit's are repo-relative and need the unit as their first segment.
    const loc = (f) => (scan.rootIsRepo ? f : `${unit.name}/${f}`)
    const entries = []
    for (const f of docs) {
      const { title, lines, missing } = await mdStats(path.join(unit.dir, f))
      entries.push({ rel: f, row: mdLine(loc(f), title, lines, missing) })
    }
    for (const part of partitionDocs(entries, 1)) {
      emissions.push({
        file: next(part.label ? `TREE-MD-${slug(`${unit.name}-${part.label}`)}.md` : `TREE-MD-${slug(unit.name)}.md`),
        body: part.rows.join("\n"),
        summary: part.label ? `${fmt(part.rows.length)} docs · ${part.label}` : `${fmt(part.rows.length)} docs`,
      })
    }
  }

  // Authored canon alongside the scaffold.
  const authored = []
  try {
    for (const f of (await fs.readdir(P.dev)).sort()) {
      if (!f.toLowerCase().endsWith(".md")) continue
      if (f === "TREE-FILE.md" || f === "TREE-MD.md") continue
      if (f.startsWith("TREE-FILE-") || f.startsWith("TREE-MD-")) continue
      const { title, lines, missing } = await mdStats(path.join(P.dev, f))
      authored.push(mdLine(`dev/${f}`, title, lines, missing))
    }
  } catch {
    /* no scaffold yet */
  }
  if (authored.length) {
    emissions.push({
      file: next("TREE-MD-dev.md"),
      body: authored.join("\n"),
      summary: `${fmt(authored.length)} authored docs`,
    })
  }

  for (const e of emissions) {
    await writeAtomic(path.join(P.dev, e.file), `${e.body}\n`)
  }

  try {
    const keep = new Set(emissions.map((e) => e.file))
    for (const f of await fs.readdir(P.dev)) {
      if (f.startsWith("TREE-MD-") && f.endsWith(".md") && !keep.has(f)) {
        await fs.rm(path.join(P.dev, f), { force: true })
      }
    }
  } catch {
    /* stale slice is harmless */
  }

  return [
    `# ${path.basename(root)} — markdown documentation map (name + location + title + size, never contents)`,
    "",
    `generated: ${now()}`,
    `scope: ${scan.rootIsRepo ? "single repository" : `${fmt(scan.units.length)} git repos`} · ${fmt(tracked)} tracked .md docs · ${fmt(authored.length)} authored docs under dev/`,
    `base: ${root} — every path below is relative to this directory`,
    `purpose: single source of truth for documentation management and upkeep. The document-master starts from this index.`,
    `legend: \`- <path>  "Title"  (N lines)\` — "Title" is the doc's first \`#\` heading; (N lines) is its size.`,
    `refresh: call the \`devtree_refresh\` MCP tool if \`devtree_status\` reports stale (older than 5 minutes).`,
    "",
    "## SLICES",
    "",
    "| slice (relative to this file) | scope | size |",
    "|---|---|---|",
    ...emissions.map(
      (e) => `| \`${e.file}\` | ${e.summary.replace(/\|/g, "/")} | ${fmt(e.body.split("\n").length)} lines |`,
    ),
    "",
  ].join("\n")
}

/* ------------------------------------------------------------ scan state */

async function readStamp(P) {
  try {
    const raw = await fs.readFile(P.stamp, "utf8")
    const m = /\{[\s\S]*\}/.exec(raw)
    return m ? JSON.parse(m[0]) : null
  } catch {
    return null
  }
}

async function readWatchdog(P) {
  try {
    const raw = await fs.readFile(P.watchdog, "utf8")
    const data = JSON.parse(raw)
    const t = parseStamp(data.tick_at)
    const ageMs = t === null ? null : Date.now() - t
    return {
      tick_at: data.tick_at ?? null,
      pid: data.pid ?? null,
      age_seconds: ageMs === null ? null : Math.max(0, Math.round(ageMs / 1000)),
      alive: ageMs !== null && ageMs >= 0 && ageMs < WATCHDOG_STALE_MS,
    }
  } catch {
    return null
  }
}

/**
 * Pure read of the on-disk truth. Never writes, never throws. This is what the
 * MCP `status` tool returns and what health is derived from.
 */
export async function readStatus(root) {
  const P = paths(root)
  let generated = null
  let generatedAt = null
  let ok = true
  let warning = false
  let slices = 0
  try {
    const content = await fs.readFile(P.tree, "utf8")
    warning = content.trimStart().startsWith("WARNING")
    const m = /^generated: (.+)$/m.exec(content.slice(0, 4096))
    if (m) {
      generated = m[1].trim()
      generatedAt = parseStamp(generated)
    }
    if (!generated) ok = false
    if (warning) ok = false
  } catch {
    ok = false
  }
  try {
    slices = (await fs.readdir(P.dev)).filter((f) => f.startsWith("TREE-FILE-") && f.endsWith(".md")).length
  } catch {
    slices = 0
  }

  const stampData = await readStamp(P)
  if (stampData && stampData.ok === false) ok = false

  const ageMs = generatedAt === null ? null : Date.now() - generatedAt
  const stale = ageMs === null || ageMs < 0 || ageMs > STALE_MS
  const watchdog = await readWatchdog(P)

  let message
  if (warning) message = "tree map DOWN: the index begins with WARNING"
  else if (!ok) message = "tree map missing or unreadable"
  else if (stale) message = `tree map stale: generated ${ageMs === null ? "unknown" : `${Math.round(ageMs / 1000)}s`} ago (limit ${Math.round(STALE_MS / 1000)}s)`
  else message = "tree map fresh"

  return {
    root,
    ok,
    stale,
    generated,
    age_seconds: ageMs === null ? null : Math.max(0, Math.round(ageMs / 1000)),
    stale_after_seconds: Math.round(STALE_MS / 1000),
    slices,
    last_scan_at: stampData?.at ?? generated,
    last_scan_ms: typeof stampData?.ms === "number" ? stampData.ms : null,
    last_scan_reason: stampData?.reason ?? null,
    consecutive_failures: typeof stampData?.failures === "number" ? stampData.failures : 0,
    watchdog,
    message,
  }
}

/** Health is derived, so the plugin and the MCP can never disagree. */
export async function writeHealth(root) {
  const P = paths(root)
  const s = await readStatus(root)
  const payload = {
    ok: s.ok,
    generator: "tree-map",
    version: 4,
    root,
    last_tick_at: s.watchdog?.tick_at ?? null,
    watchdog_alive: s.watchdog?.alive ?? false,
    watchdog_age_seconds: s.watchdog?.age_seconds ?? null,
    last_scan_at: s.last_scan_at,
    last_scan_ms: s.last_scan_ms,
    last_scan_reason: s.last_scan_reason,
    tree_file_generated: s.generated,
    age_seconds: s.age_seconds,
    stale: s.stale,
    stale_after_seconds: s.stale_after_seconds,
    slices: s.slices,
    consecutive_failures: s.consecutive_failures,
    message: s.message,
  }
  await writeAtomic(P.health, `${JSON.stringify(payload, null, 2)}\n`)
  return payload
}

/** Written only by the watchdog, so a dead watchdog is visible as such. */
export async function writeWatchdog(root) {
  const P = paths(root)
  const body = JSON.stringify({ tick_at: now(), pid: process.pid }, null, 2) + "\n"
  try {
    await writeAtomic(P.watchdog, body)
  } catch {
    /* liveness is advisory */
  }
}

/* ------------------------------------------------------------------ lock */

async function withLock(dev, fn) {
  const lock = path.join(dev, ".tree.lock")
  const deadline = Date.now() + 30_000
  for (;;) {
    try {
      const handle = await fs.open(lock, "wx")
      await handle.writeFile(JSON.stringify({ pid: process.pid, at: new Date().toISOString() }))
      await handle.close()
      break
    } catch (err) {
      if (err?.code !== "EEXIST") throw err
      // A crashed caller must not block the next scan for two minutes: if the
      // PID in the lock is gone, the lock is garbage. PID reuse is covered by
      // the age fallback below.
      const holder = await readLock(lock)
      if (holder?.pid && !pidAlive(holder.pid)) {
        await fs.rm(lock, { force: true })
        continue
      }
      try {
        const st = await fs.stat(lock)
        if (Date.now() - st.mtimeMs > 120_000) {
          await fs.rm(lock, { force: true })
          continue
        }
      } catch {
        /* lock vanished between open and stat — retry */
      }
      if (Date.now() > deadline) throw new Error("tree map lock is held (another scan has been running for over 30s)")
      await sleep(100)
    }
  }
  try {
    return await fn()
  } finally {
    try {
      await fs.rm(lock, { force: true })
    } catch {
      /* already gone */
    }
  }
}

async function readLock(lock) {
  try {
    return JSON.parse(await fs.readFile(lock, "utf8"))
  } catch {
    return null
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === "EPERM"
  }
}

/* -------------------------------------------------------------- regenerate */

/**
 * Full regeneration under the lock. Used by the watchdog AND by the MCP, so it
 * must be safe to call from two processes at once.
 */
export async function regenerate(root, { reason = "manual" } = {}) {
  const P = paths(root)
  const started = Date.now()
  let scanOk = true
  let error = null

  await fs.mkdir(P.dev, { recursive: true })

  const previous = await readStamp(P)

  await withLock(P.dev, async () => {
    const jobs = [
      { target: P.tree, system: "FILE TREE SYSTEM", generate: () => generateTree(root) },
      { target: P.md, system: "MARKDOWN DOC INDEX", generate: () => generateMd(root) },
    ]
    for (const job of jobs) {
      try {
        const body = await job.generate()
        await writeAtomic(job.target, body)
      } catch (err) {
        scanOk = false
        error = err instanceof Error ? err.message : String(err)
        try {
          await writeAtomic(job.target, loudError(err, `${reason} regeneration failed`, job.system))
        } catch {
          /* the loud error is best effort */
        }
      }
    }

    const failures = scanOk ? 0 : (typeof previous?.failures === "number" ? previous.failures : 0) + 1
    const ms = Date.now() - started
    try {
      await writeAtomic(
        P.stamp,
        `${JSON.stringify({ at: now(), iso: new Date().toISOString(), reason, ms, ok: scanOk, failures }, null, 2)}\n`,
      )
    } catch {
      /* mtime is what the dirty check uses */
    }
  })

  await writeHealth(root)
  const status = await readStatus(root)
  return { ...status, scan_ok: scanOk, error, duration_ms: Date.now() - started }
}
