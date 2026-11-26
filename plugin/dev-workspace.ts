import { Plugin } from "@opencode/plugin"
import { execFile } from "node:child_process"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"

/**
 * dev-workspace — owns <project>/dev/ for the delegation loop, in ANY repository.
 *
 * There is no project constant in this file. Every path is derived at setup()
 * from `ctx.location.project.canonical`, and all state lives in the closure, so
 * two projects served by one long-lived service never share a variable.
 *
 * BOOTSTRAP — on load it ensures the scaffold the loop needs:
 *
 *   dev/
 *   ├── .gitignore              "*" — written ONLY when we created dev/
 *   ├── SESSIONCONTINUANCE.md   skeleton with the document-master's section labels
 *   ├── directive.md            empty
 *   ├── reports/                the orchestrator's sole writable surface
 *   ├── runs/                   long-job logs + pidfiles
 *   ├── shots/                  rendered-surface screenshots
 *   ├── TREE-FILE.md            index of structure slices (generated)
 *   ├── TREE-FILE-<slice>.md    structure slice (generated)
 *   ├── TREE-MD.md              index of documentation slices (generated)
 *   └── TREE-MD-<slice>.md      documentation slice (generated)
 *
 * Nothing existing is ever overwritten. If dev/ already exists we add only
 * what is missing, and we never write the ignore file into a directory we did
 * not create — self-ignoring an existing dev/ could hide real source from git.
 *
 * GUARD — structural, not name-based. The plugin activates only when the
 * project root is a git repository, carries AGENTS.md, or already has dev/.
 * A multi-repo workspace (root is not itself a repo, children are) qualifies
 * through its children. Opening opencode in an arbitrary directory does
 * nothing.
 *
 * BUDGET — a repo map that cannot be read is not a map. The map is always an
 * index plus slices, each slice capped, so a tier reads the index and then only
 * the slices its chunk owns. A slice that still exceeds the cap is truncated
 * with an explicit count, never silently.
 *
 * Lifecycle: initial generation at setup, then a debounced event trigger plus an
 * unref'd watchdog that runs a cheap dirty check first. Writes are atomic.
 *
 * Failure contract: any generation error replaces the affected file with a LOUD
 * warning and full error detail, and dev/.tree-health.json flips to ok:false.
 * setup() itself is not wrapped in a swallowing try/catch: if the plugin fails
 * to load, opencode surfaces it.
 */

const DEV = "dev"
const SCAN_INTERVAL_MS = 60_000
const FORCE_SCAN_CEILING_MS = 10 * 60_000
const GIT_TIMEOUT = 20_000
const FIND_TIMEOUT = 30_000
const TREE_DIRS = ["node_modules", ".git", "target", "dist", ".venv"]

const MAX_DEPTH = 3
const BIG_DIR = 80
const FILE_CAP = 24
const DIRNAME_CAP = 14
const SLICE_BUDGET = 1200
const MD_BUDGET = 500
const SKIP_DIRS = new Set(["node_modules", "target", "dist"])

const fmt = (n: number) => n.toLocaleString("en-US")

const pad = (x: number) => String(x).padStart(2, "0")
const stamp = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} local`
const now = () => stamp(new Date())
const localDateString = () => {
  const d = new Date()
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim()
const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "root"

const execFileAsync = (
  file: string,
  args: string[],
  opts: { timeout?: number; maxBuffer?: number },
): Promise<{ stdout: string; stderr: string }> =>
  new Promise((resolve, reject) => {
    const child = execFile(file, args, { encoding: "utf8", ...opts }, (err, stdout, stderr) => {
      if (err) reject(err)
      else resolve({ stdout, stderr })
    })
    child.unref()
  })

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

function loudError(err: unknown, phase: string, system: string): string {
  const detail = err instanceof Error ? `${err.message}\n${err.stack ?? ""}` : String(err)
  return [
    `WARNING - ${system} IS DOWN. IF YOU ARE READING THIS AND YOU ARE MID DIRECTIVE - STOP AND ESCALATE IMMEDIATELY - DO NO FURTHER WORK UNTIL THIS IS RESOLVED: ${phase} — ${oneLine(detail)}`,
    "",
    detail,
    "",
    `detected at: ${now()}`,
    "generator: ~/.config/opencode/plugin/dev-workspace.ts (auto-loaded by opencode)",
    "recovery: restart opencode (plugins load at startup), then re-check this file. If it is not rebuilt, escalate.",
  ].join("\n") + "\n"
}

async function writeAtomic(target: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(target), { recursive: true })
  const tmp = `${target}.tmp-${process.pid}`
  await fs.writeFile(tmp, content)
  await fs.rename(tmp, target)
}

async function writeIfAbsent(target: string, content: string): Promise<void> {
  if (await exists(target)) return
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.writeFile(target, content)
}

/* ------------------------------------------------------------------ scan */

type Unit = { name: string; dir: string; isRepo: boolean }
type Scan = { rootIsRepo: boolean; units: Unit[]; others: string[]; rootFiles: string[] }

async function listUnits(root: string): Promise<Scan> {
  if (await exists(path.join(root, ".git"))) {
    return {
      rootIsRepo: true,
      units: [{ name: path.basename(root), dir: root, isRepo: true }],
      others: [],
      rootFiles: [],
    }
  }

  const entries = await fs.readdir(root, { withFileTypes: true })
  const units: Unit[] = []
  const others: string[] = []
  const rootFiles: string[] = []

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

async function trackedFiles(dir: string): Promise<string[]> {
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

/* ---------------------------------------------------------------- render */

type TreeNode = { dirs: Map<string, TreeNode>; files: Set<string>; total: number }

function newNode(): TreeNode {
  return { dirs: new Map(), files: new Set(), total: 0 }
}

function buildTree(paths: string[]): TreeNode {
  const root = newNode()
  for (const p of paths) {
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
  const total = (n: TreeNode): number => {
    n.total = n.files.size
    for (const c of n.dirs.values()) n.total += total(c)
    return n.total
  }
  total(root)
  return root
}

function render(node: TreeNode, depth: number, prefix: string): string[] {
  const dirs = [...node.dirs.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const files = [...node.files].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

  const entries: { label: string; child?: TreeNode }[] = dirs.map(([name, child]) => ({
    label: `${name}/`,
    child,
  }))
  const shownFiles = files.slice(0, FILE_CAP)
  for (const f of shownFiles) entries.push({ label: f })
  if (files.length > FILE_CAP) entries.push({ label: `… (+${fmt(files.length - FILE_CAP)} more files)` })

  const lines: string[] = []
  entries.forEach((e, i) => {
    const last = i === entries.length - 1
    const branch = last ? "└── " : "├── "
    const childPrefix = prefix + (last ? "    " : "│   ")
    if (!e.child) {
      lines.push(prefix + branch + e.label)
      return
    }
    const n = e.child
    const collapsed = depth >= MAX_DEPTH || n.total > BIG_DIR
    if (!collapsed) {
      lines.push(prefix + branch + e.label)
      lines.push(...render(n, depth + 1, childPrefix))
      return
    }
    let l = `${prefix + branch + e.label} (${fmt(n.total)} files)`
    const childNames = [...n.dirs.keys()].sort()
    if (childNames.length) {
      const shown = childNames.slice(0, DIRNAME_CAP).join(", ")
      const more = childNames.length > DIRNAME_CAP ? `, … (+${childNames.length - DIRNAME_CAP} dirs)` : ""
      l += ` — ${shown}${more}`
    }
    lines.push(l)
  })
  return lines
}

async function dirCount(dir: string): Promise<number> {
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

async function shallowLines(dir: string, name: string, isLast: boolean, prefix: string, depth = 0): Promise<string[]> {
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

/** Truncate a rendered block to the budget, saying so explicitly. */
function bound(lines: string[], budget: number, hint: string): { lines: string[]; truncated: boolean } {
  if (lines.length <= budget) return { lines, truncated: false }
  const dropped = lines.length - budget
  const kept = lines.slice(0, budget)
  kept.push(`… (${fmt(dropped)} lines omitted — narrow your scope into ${hint})`)
  return { lines: kept, truncated: true }
}

type Emission = { file: string; body: string; summary: string }

/** Split one unit's file list into emissions that each stay under the budget. */
function sliceUnit(unit: Unit, files: string[], budget: number, mk: (name: string) => string): Emission[] {
  const whole = render(buildTree(files), 0, "")
  if (whole.length <= budget) {
    return [{ file: mk(unit.name), body: whole.join("\n"), summary: `${fmt(files.length)} files` }]
  }
  const groups = new Map<string, string[]>()
  for (const f of files) {
    const key = f.includes("/") ? f.split("/")[0] : "(root files)"
    const arr = groups.get(key)
    if (arr) arr.push(f)
    else groups.set(key, [f])
  }
  const out: Emission[] = []
  for (const key of [...groups.keys()].sort()) {
    const group = groups.get(key)!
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

type DocEntry = { rel: string; row: string }

/**
 * Partition documentation rows until every emitted slice fits the budget.
 * A single subdirectory holding thousands of docs is the normal shape of a
 * fixture corpus, so one level of splitting is not enough — this descends by
 * path depth and only truncates at depth 5, where it says so explicitly.
 */
function partitionDocs(entries: DocEntry[], depth: number): { label: string; rows: string[] }[] {
  if (entries.length <= MD_BUDGET) return [{ label: "", rows: entries.map((e) => e.row) }]
  if (depth > 5) {
    const rows = entries.slice(0, MD_BUDGET).map((e) => e.row)
    rows.push(`… (${fmt(entries.length - MD_BUDGET)} more docs omitted — narrow your scope into this directory)`)
    return [{ label: "", rows }]
  }
  const groups = new Map<string, DocEntry[]>()
  for (const e of entries) {
    const parts = e.rel.split("/")
    const label = parts.length > depth ? parts.slice(0, depth).join("/") : "(files)"
    const arr = groups.get(label)
    if (arr) arr.push(e)
    else groups.set(label, [e])
  }
  const out: { label: string; rows: string[] }[] = []
  for (const [label, group] of [...groups.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    for (const sub of partitionDocs(group, depth + 1)) {
      out.push({ label: sub.label || label, rows: sub.rows })
    }
  }
  return out
}

/* ---------------------------------------------------------------- setup */

export default Plugin.define({
  id: "orchestrator.dev-workspace",
  async setup(ctx) {
    const root = ctx.location?.project?.canonical
    if (!root) return
    if (root === os.homedir()) return

    const dev = path.join(root, DEV)
    const P = {
      dev,
      tree: path.join(dev, "TREE-FILE.md"),
      md: path.join(dev, "TREE-MD.md"),
      health: path.join(dev, ".tree-health.json"),
      stamp: path.join(dev, ".tree-scan-stamp"),
      reports: path.join(dev, "reports"),
      runs: path.join(dev, "runs"),
      shots: path.join(dev, "shots"),
      continuance: path.join(dev, "SESSIONCONTINUANCE.md"),
      directive: path.join(dev, "directive.md"),
      gitignore: path.join(dev, ".gitignore"),
    }

    const scan0 = await listUnits(root).catch(() => null)
    const qualifies = !!(scan0 && (scan0.rootIsRepo || scan0.units.length > 0 || (await exists(path.join(root, "AGENTS.md"))) || (await exists(dev))))
    if (!qualifies) return

    /* ---------------------------------------------------------- bootstrap */

    const CONTINUANCE = [
      "# SESSION CONTINUANCE",
      "",
      "<!-- Written by the document-master. One physical line per entry, pointer-shaped.",
      "     Detail lives in dev/reports/ — never inline it here. -->",
      "",
      "## ▶ VOLATILE STATE",
      "",
      "_(empty — no work recorded yet)_",
      "",
      "## OPEN NEXT STEPS",
      "",
      "_(empty)_",
      "",
      "## STABLE — LOCKED DECISIONS",
      "",
      "_(none recorded in this repository)_",
      "",
      "## STABLE — COMMIT LEDGER",
      "",
      "_(empty)_",
      "",
      "## STABLE — ROLES",
      "",
      "- manager — partitions work, dispatches, decides commits",
      "- orchestrator — one per task, owns the gather→implement cascade and the reports",
      "- gather / implement / poller — leaves",
      "- document-master — sole writer of this file and directive.md",
      "",
    ].join("\n")

    const IGNORE_BEGIN = "# --- opencode dev-workspace state (managed) ---"
    const IGNORE_END = "# --- end opencode dev-workspace state ---"
    // Only artifacts THIS plugin creates. Never SESSIONCONTINUANCE.md or
    // directive.md — whether those are committed is the repository's choice.
    const IGNORE_BLOCK = [
      IGNORE_BEGIN,
      ".gitignore",
      "TREE-FILE.md",
      "TREE-FILE-*.md",
      "TREE-MD.md",
      "TREE-MD-*.md",
      ".tree-health.json",
      ".tree-scan-stamp",
      "reports/",
      "runs/",
      "shots/",
      IGNORE_END,
      "",
    ].join("\n")

    /**
     * Append the managed ignore block to an EXISTING dev/.gitignore.
     * Idempotent: never rewrites, never duplicates. Only reached when dev/ was
     * not created by us, because a directory we did not make may hold real
     * source and must never be blanket-ignored.
     */
    const ensureOwnedIgnore = async (): Promise<boolean> => {
      let current = ""
      try {
        current = await fs.readFile(P.gitignore, "utf8")
      } catch {
        current = ""
      }
      if (current.includes(IGNORE_BEGIN)) return true
      try {
        const sep = current.length === 0 ? "" : current.endsWith("\n") ? "\n" : "\n\n"
        await fs.writeFile(P.gitignore, current + sep + IGNORE_BLOCK)
        return true
      } catch {
        return false
      }
    }

    let scaffoldOk = true
    try {
      const created = !(await exists(dev))
      await fs.mkdir(P.reports, { recursive: true })
      await fs.mkdir(P.runs, { recursive: true })
      await fs.mkdir(P.shots, { recursive: true })
      if (created) {
        // We made this directory, so it holds nothing but loop state: suppress
        // the whole thing, including this file.
        await writeIfAbsent(P.gitignore, "*\n")
      } else if (!(await ensureOwnedIgnore())) {
        // An existing dev/ may hold real source. Ignore only our own artifacts.
        console.error(`[dev-workspace] could not add the managed ignore block to ${P.gitignore}`)
      }
      await writeIfAbsent(P.continuance, CONTINUANCE)
      await writeIfAbsent(P.directive, "")
    } catch (err) {
      scaffoldOk = false
      console.error(`[dev-workspace] scaffold failed at ${dev}: ${err instanceof Error ? err.message : err}`)
    }
    if (!scaffoldOk) return

    /* ------------------------------------------------------------ runtime */

    let running = false
    let queued = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let lastScanAt = 0
    let lastScanMs = 0
    let lastScanReason: "initial" | "event" | "dirty" | "ceiling" | "none" = "none"
    let lastScanOk = false
    let consecutiveFailures = 0

    const readGenerated = async (): Promise<string> => {
      try {
        const head = (await fs.readFile(P.tree, "utf8")).slice(0, 512)
        const m = head.match(/^generated: (.+)$/m)
        return m ? m[1].trim() : ""
      } catch {
        return ""
      }
    }

    const writeHealth = async (): Promise<void> => {
      try {
        const generated = await readGenerated()
        const ok = lastScanOk === true && generated.slice(0, 10) === localDateString()
        const payload = {
          ok,
          plugin: "dev-workspace",
          version: 3,
          root,
          last_tick_at: now(),
          last_scan_at: lastScanAt ? stamp(new Date(lastScanAt)) : null,
          last_scan_ms: lastScanMs,
          last_scan_reason: lastScanReason,
          tree_file_generated: generated,
          consecutive_failures: consecutiveFailures,
          message: ok
            ? "tree map fresh"
            : consecutiveFailures > 0
              ? "tree map stale: last scan failed"
              : "tree map stale: not scanned today",
        }
        await writeAtomic(P.health, `${JSON.stringify(payload, null, 2)}\n`)
      } catch (err) {
        console.error(`[dev-workspace] health write failed: ${err instanceof Error ? err.message : err}`)
      }
    }

    /* --------------------------------------------------------- generators */

    const generateTree = async (): Promise<string> => {
      const scan = await listUnits(root)
      const emissions: Emission[] = []
      let total = 0

      for (const unit of scan.units) {
        const files = await trackedFiles(unit.dir)
        total += files.length
        emissions.push(...sliceUnit(unit, files, SLICE_BUDGET, (n) => `TREE-FILE-${slug(n)}.md`))
      }

      if (!scan.rootIsRepo) {
        if (scan.rootFiles.length) {
          emissions.push({ file: "TREE-FILE-workspace-root.md", body: scan.rootFiles.join("\n"), summary: "workspace root files" })
        }
        for (const name of scan.others) {
          const rendered = await shallowLines(path.join(root, name), name, true, "")
          const bounded = bound(rendered, SLICE_BUDGET, `${name}/`)
          emissions.push({
            file: `TREE-FILE-workspace-${slug(name)}.md`,
            body: bounded.lines.join("\n"),
            summary: `${name}/ — non-git workspace dir${bounded.truncated ? " · truncated" : ""}`,
          })
        }
      }

      for (const e of emissions) {
        await writeAtomic(path.join(dev, e.file), `${e.body}\n`)
      }

      const index = [
        `# ${path.basename(root)} — repo map (structure only — names, never contents)`,
        "",
        `generated: ${now()}`,
        `scope: ${scan.rootIsRepo ? "single repository" : `${fmt(scan.units.length)} git repos`} · ${fmt(total)} tracked files · gitignore-filtered (no build junk)`,
        `purpose: slicing delegates into disjoint file scopes. Contents live in the repo; code semantics belong to the gather tier.`,
        `budget: this index plus slices of ≤${fmt(SLICE_BUDGET)} lines. Read the index, then ONLY the slice(s) your chunk owns.`,
        "",
        "## SLICES",
        "",
        "| slice (relative to this file) | scope | size |",
        "|---|---|---|",
        ...emissions.map((e) => `| \`${e.file}\` | ${e.summary.replace(/\|/g, "/")} | ${fmt(e.body.split("\n").length)} lines |`),
        "",
      ].join("\n")

      // Retire slices from a previous scan that this scan no longer produces.
      try {
        const keep = new Set(emissions.map((e) => e.file))
        for (const f of await fs.readdir(dev)) {
          if (f.startsWith("TREE-FILE-") && f.endsWith(".md") && !keep.has(f)) await fs.rm(path.join(dev, f))
        }
      } catch {
        /* a stale slice is harmless; the index no longer points at it */
      }

      return index
    }

    const mdStats = async (file: string): Promise<{ title: string | null; lines: number; missing: boolean }> => {
      let content: string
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
      let title: string | null = null
      for (const line of raw) {
        const m = line.match(/^\s*#\s+(.+?)\s*$/)
        if (m && m[1].trim()) {
          title = m[1].trim()
          break
        }
      }
      return { title, lines, missing: false }
    }

    const mdLine = (loc: string, title: string | null, lines: number, missing: boolean): string => {
      const t = title ? oneLine(title) : ""
      const titleStr = t ? `"${t.length > 80 ? t.slice(0, 80) + "…" : t}"` : "(no # heading)"
      const sizeStr = lines < 0 ? (missing ? "(missing on disk)" : "(unreadable)") : `(${fmt(lines)} lines)`
      return `- ${loc}  ${titleStr}  ${sizeStr}`
    }

    const generateMd = async (): Promise<string> => {
      const scan = await listUnits(root)
      const emissions: Emission[] = []
      let tracked = 0

      for (const unit of scan.units) {
        const docs = (await trackedFiles(unit.dir))
          .filter((f) => f.toLowerCase().endsWith(".md"))
          .sort()
        if (!docs.length) continue
        tracked += docs.length

        // A single-repo project's paths are already root-relative; a workspace
        // unit's are repo-relative and need the unit as their first segment.
        const loc = (f: string) => (scan.rootIsRepo ? f : `${unit.name}/${f}`)
        const entries: DocEntry[] = []
        for (const f of docs) {
          const { title, lines, missing } = await mdStats(path.join(unit.dir, f))
          entries.push({ rel: f, row: mdLine(loc(f), title, lines, missing) })
        }
        for (const part of partitionDocs(entries, 1)) {
          emissions.push({
            file: part.label ? `TREE-MD-${slug(`${unit.name}-${part.label}`)}.md` : `TREE-MD-${slug(unit.name)}.md`,
            body: part.rows.join("\n"),
            summary: part.label ? `${fmt(part.rows.length)} docs · ${part.label}` : `${fmt(part.rows.length)} docs`,
          })
        }
      }

      // Authored canon alongside the scaffold.
      const authored: string[] = []
      try {
        for (const f of (await fs.readdir(dev)).sort()) {
          if (!f.toLowerCase().endsWith(".md")) continue
          if (f === "TREE-FILE.md" || f === "TREE-MD.md") continue
          if (f.startsWith("TREE-FILE-") || f.startsWith("TREE-MD-")) continue
          const { title, lines, missing } = await mdStats(path.join(dev, f))
          authored.push(mdLine(`dev/${f}`, title, lines, missing))
        }
      } catch {
        /* no scaffold yet */
      }
      if (authored.length) {
        emissions.push({ file: "TREE-MD-dev.md", body: authored.join("\n"), summary: `${fmt(authored.length)} authored docs` })
      }

      for (const e of emissions) {
        await writeAtomic(path.join(dev, e.file), `${e.body}\n`)
      }

      try {
        const keep = new Set(emissions.map((e) => e.file))
        for (const f of await fs.readdir(dev)) {
          if (f.startsWith("TREE-MD-") && f.endsWith(".md") && !keep.has(f)) await fs.rm(path.join(dev, f))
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
        "",
        "## SLICES",
        "",
        "| slice (relative to this file) | scope | size |",
        "|---|---|---|",
        ...emissions.map((e) => `| \`${e.file}\` | ${e.summary.replace(/\|/g, "/")} | ${fmt(e.body.split("\n").length)} lines |`),
        "",
      ].join("\n")
    }

    /* ------------------------------------------------------- dirty / run */

    const nearestExistingMtime = async (p: string): Promise<number | null> => {
      let cur = path.dirname(p)
      for (let i = 0; i < 8; i++) {
        try {
          return (await fs.stat(cur)).mtimeMs
        } catch {
          const up = path.dirname(cur)
          if (up === cur) return null
          cur = up
        }
      }
      return null
    }

    const isDirty = async (): Promise<boolean> => {
      let stampMs: number
      try {
        stampMs = (await fs.stat(P.stamp)).mtimeMs
      } catch {
        return true
      }

      let scan: Scan
      try {
        scan = await listUnits(root)
      } catch {
        return true
      }

      for (const unit of scan.units) {
        let stdout: string
        try {
          const res = await execFileAsync(
            "git",
            ["-C", unit.dir, "ls-files", "-m", "-d", "-o", "-t", "-z", "--exclude-standard"],
            { timeout: GIT_TIMEOUT, maxBuffer: 16 * 1024 * 1024 },
          )
          stdout = res.stdout
        } catch {
          return true
        }
        for (const entry of stdout.split("\0")) {
          if (!entry) continue
          const abs = path.join(unit.dir, entry.slice(2))
          let m: number | null
          try {
            m = (await fs.stat(abs)).mtimeMs
          } catch {
            m = await nearestExistingMtime(abs)
          }
          if (m === null || m > stampMs) return true
        }
      }

      for (const name of scan.others) {
        try {
          const { stdout } = await execFileAsync(
            "find",
            [
              path.join(root, name),
              "(",
              ...TREE_DIRS.flatMap((d) => ["-name", d]),
              ")",
              "-prune", "-o", "-newer", P.stamp, "-print", "-quit",
            ],
            { timeout: FIND_TIMEOUT, maxBuffer: 1 * 1024 * 1024 },
          )
          if (stdout.trim().length > 0) return true
        } catch {
          return true
        }
      }

      for (const name of scan.rootFiles) {
        try {
          if ((await fs.stat(path.join(root, name))).mtimeMs > stampMs) return true
        } catch {
          return true
        }
      }

      return false
    }

    const run = async (reason: "initial" | "event" | "dirty" | "ceiling"): Promise<void> => {
      if (running) {
        queued = true
        return
      }
      running = true
      const started = Date.now()
      const phase = reason === "initial" ? "initial generation failed" : "regeneration failed"
      let ok = true
      const jobs = [
        { target: P.tree, system: "FILE TREE SYSTEM", generate: generateTree },
        { target: P.md, system: "MARKDOWN DOC INDEX", generate: generateMd },
      ]
      try {
        for (const job of jobs) {
          try {
            await writeAtomic(job.target, await job.generate())
          } catch (err) {
            ok = false
            try {
              await writeAtomic(job.target, loudError(err, phase, job.system))
            } catch (writeErr) {
              console.error(`[dev-workspace] ${job.system} loud-error write failed: ${writeErr instanceof Error ? writeErr.message : writeErr}`)
            }
          }
        }
      } finally {
        running = false
        lastScanMs = Date.now() - started
        lastScanReason = reason
        if (ok) {
          lastScanOk = true
          lastScanAt = Date.now()
          consecutiveFailures = 0
          try {
            await fs.writeFile(P.stamp, `${new Date().toISOString()}\n`)
          } catch (err) {
            console.error(`[dev-workspace] stamp write failed: ${err instanceof Error ? err.message : err}`)
          }
        } else {
          lastScanOk = false
          consecutiveFailures++
        }
        await writeHealth()
        if (queued) {
          queued = false
          void run(reason)
        }
      }
    }

    const tick = async (): Promise<void> => {
      if (running) {
        await writeHealth()
        return
      }
      const dirty = await isDirty()
      const ts = Date.now()
      if (dirty || (lastScanAt !== 0 && ts - lastScanAt > FORCE_SCAN_CEILING_MS)) {
        await run(dirty ? "dirty" : "ceiling")
      } else {
        await writeHealth()
      }
    }

    const schedule = (ms: number): void => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        void run("event")
      }, ms)
      timer.unref()
    }

    // One watchdog per PROJECT ROOT. A service may host several projects; the
    // registry is keyed by root so instances never clear each other's timer.
    const registry = globalThis as unknown as Record<symbol, Map<string, ReturnType<typeof setInterval>> | undefined>
    const TIMER_KEY = Symbol.for("orchestrator.dev-workspace.intervals")
    if (!registry[TIMER_KEY]) registry[TIMER_KEY] = new Map()
    const intervals = registry[TIMER_KEY]!
    let interval = intervals.get(root)
    let ownsInterval = false
    if (!interval) {
      interval = setInterval(() => void tick(), SCAN_INTERVAL_MS)
      interval.unref()
      intervals.set(root, interval)
      ownsInterval = true
    }

    // Kick the first scan off but do NOT await it: a cold scan of a large
    // multi-repo workspace takes seconds, and blocking setup() past opencode's
    // activation budget fails the whole location's plugin set. The scaffold is
    // already on disk, and dev/.tree-health.json reports ok:false until the
    // first scan lands, so a reader always knows whether the map is ready.
    void run("initial")

    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          if (event.type === "filesystem.changed") schedule(1500)
          else if (event.type === "session.idle") schedule(300)
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          for (const t of [P.tree, P.md]) {
            try {
              await writeAtomic(t, loudError(err, "capture loop (event subscription) died", "WORKSPACE MAP"))
            } catch (writeErr) {
              console.error(`[dev-workspace] loud-error write failed: ${writeErr instanceof Error ? writeErr.message : writeErr}`)
            }
          }
          console.error(`[dev-workspace] capture loop died: ${err instanceof Error ? err.message : err}`)
        }
      }
    })()

    return () => {
      controller.abort()
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      if (ownsInterval && interval) {
        clearInterval(interval)
        if (intervals.get(root) === interval) intervals.delete(root)
      }
    }
  },
})
