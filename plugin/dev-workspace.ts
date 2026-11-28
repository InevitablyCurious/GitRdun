import { Plugin } from "@opencode/plugin"
import { execFile as execFileCb } from "node:child_process"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  DEV,
  exists,
  paths,
  readStatus,
  regenerate,
  writeAtomic,
  writeHealth,
  writeIfAbsent,
  writeWatchdog,
} from "../lib/tree-map.mjs"

/**
 * dev-workspace — owns <project>/dev/ for the delegation loop, in ANY repository.
 *
 * This file is the WATCHDOG half of the tree map. The generator itself lives in
 * lib/tree-map.mjs and is shared with mcp/tree-map-mcp.mjs, so the map a model
 * refreshes on demand is byte-for-byte the map this loop produces.
 *
 * Why the split: generation triggered only by events is stale exactly when an
 * event is missed or this watchdog dies. The MCP server is the pull-based
 * fallback — it can regenerate with no help from this process. Both take
 * dev/.tree.lock, so they never interleave.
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
 *   ├── TREE-MD-<slice>.md      documentation slice (generated)
 *   ├── .tree-health.json       derived freshness (this process OR the MCP writes it)
 *   ├── .tree-watchdog.json     liveness of THIS watchdog only
 *   ├── .tree-scan-stamp        last scan metadata (mtime drives the dirty check)
 *   └── .tree.lock              cross-process scan lock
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
 * LIFECYCLE — one runtime and one interval per PROJECT ROOT, shared by every
 * setup() call for that root via a global registry with reference counting.
 * This is the fix for the old bug where a second setup() saw an existing
 * interval, declined to own it, and then the first disposer cleared it —
 * leaving the root with no watchdog at all.
 */

const SCAN_INTERVAL_MS = 60_000
const FORCE_SCAN_CEILING_MS = 10 * 60_000
const FIND_TIMEOUT = 30_000
const TREE_DIRS = ["node_modules", ".git", "target", "dist", ".venv"]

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
  ".tree-watchdog.json",
  ".tree-scan-stamp",
  ".tree.lock",
  "reports/",
  "runs/",
  "shots/",
  IGNORE_END,
  "",
].join("\n")

type Reason = "initial" | "event" | "dirty" | "ceiling"

type Runtime = {
  root: string
  refs: number
  run: (reason: Reason) => Promise<void>
  tick: () => Promise<void>
  schedule: (ms: number) => void
  dispose: () => void
}

const REGISTRY_KEY = Symbol.for("orchestrator.dev-workspace.runtimes")

const runtimes = (): Map<string, Runtime> => {
  const g = globalThis as unknown as Record<symbol, Map<string, Runtime> | undefined>
  if (!g[REGISTRY_KEY]) g[REGISTRY_KEY] = new Map()
  return g[REGISTRY_KEY]!
}

/**
 * Append the managed ignore block to an EXISTING dev/.gitignore.
 * Idempotent: replaces a stale managed block in place, never duplicates, and
 * never touches lines outside the markers. Only reached when dev/ was not
 * created by us, because a directory we did not make may hold real source and
 * must never be blanket-ignored.
 */
const ensureOwnedIgnore = async (gitignore: string): Promise<boolean> => {
  let current = ""
  try {
    current = await fs.readFile(gitignore, "utf8")
  } catch {
    current = ""
  }
  const block = IGNORE_BLOCK.trimEnd()
  const re = new RegExp(`${escapeRe(IGNORE_BEGIN)}[\\s\\S]*?${escapeRe(IGNORE_END)}`)
  try {
    if (re.test(current)) {
      const next = current.replace(re, block)
      if (next !== current) await fs.writeFile(gitignore, next)
      return true
    }
    const sep = current.length === 0 ? "" : current.endsWith("\n") ? "\n" : "\n\n"
    await fs.writeFile(gitignore, current + sep + IGNORE_BLOCK)
    return true
  } catch {
    return false
  }
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

export default Plugin.define({
  id: "orchestrator.dev-workspace",
  async setup(ctx) {
    const root = ctx.location?.project?.canonical
    if (!root) return
    if (root === os.homedir()) return

    const dev = path.join(root, DEV)
    const P = paths(root)

    /* ------------------------------------------------------------ qualify */

    const isRepo = async (dir: string) => exists(path.join(dir, ".git"))
    let qualifies = (await isRepo(root)) || (await exists(dev)) || (await exists(path.join(root, "AGENTS.md")))
    if (!qualifies) {
      try {
        for (const e of await fs.readdir(root, { withFileTypes: true })) {
          if (e.name.startsWith(".") || !e.isDirectory()) continue
          if (await isRepo(path.join(root, e.name))) {
            qualifies = true
            break
          }
        }
      } catch {
        qualifies = false
      }
    }
    if (!qualifies) return

    /* ---------------------------------------------------------- bootstrap */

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
      } else if (!(await ensureOwnedIgnore(P.gitignore))) {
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

    /* -------------------------------------------------- runtime per root */

    const registry = runtimes()
    let runtime = registry.get(root)
    if (!runtime) {
      runtime = createRuntime(root)
      registry.set(root, runtime)
    }
    runtime.refs += 1
    const owned = runtime

    /* ------------------------------------------------------- MCP surface */

    await registerMcp(ctx, root)

    /* --------------------------------------------------------- subscribe */

    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          if (event.type === "filesystem.changed") owned.schedule(1500)
          else if (event.type === "session.idle") owned.schedule(300)
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          console.error(`[dev-workspace] capture loop died: ${err instanceof Error ? err.message : err}`)
          try {
            await writeAtomic(P.tree, `WARNING - WORKSPACE MAP CAPTURE LOOP IS DOWN — event subscription died: ${err instanceof Error ? err.message : String(err)}\n\nrecovery: call devtree_refresh, then restart opencode if it fails.\n`)
          } catch {
            /* best effort */
          }
        }
      }
    })()

    return () => {
      controller.abort()
      owned.refs -= 1
      if (owned.refs <= 0) {
        owned.dispose()
        if (registry.get(root) === owned) registry.delete(root)
      }
    }
  },
})

/* -------------------------------------------------------------- runtime */

function createRuntime(root: string): Runtime {
  const P = paths(root)
  let timer: ReturnType<typeof setTimeout> | null = null
  let interval: ReturnType<typeof setInterval> | null = null
  let chain: Promise<void> | null = null
  let disposed = false

  const run = (reason: Reason): Promise<void> => {
    if (disposed) return Promise.resolve()
    if (chain) return chain
    const p = (async () => {
      try {
        const result = await regenerate(root, { reason })
        if (!result.scan_ok) console.error(`[dev-workspace] ${reason} scan failed: ${result.error ?? "unknown error"}`)
      } catch (err) {
        // Lock timeout or a filesystem failure before any file was written.
        // Health keeps reporting the previous, honest state.
        console.error(`[dev-workspace] ${reason} scan aborted: ${err instanceof Error ? err.message : err}`)
        await writeHealth(root).catch(() => undefined)
      }
    })()
    const tracked = p.finally(() => {
      if (chain === tracked) chain = null
    })
    chain = tracked
    return tracked
  }

  const isDirty = async (): Promise<boolean> => {
    let stampMs: number
    try {
      stampMs = (await fs.stat(P.stamp)).mtimeMs
    } catch {
      return true
    }

    let scan
    try {
      scan = await scanUnits(root)
    } catch {
      return true
    }

    for (const unit of scan.units) {
      let stdout: string
      try {
        const res = await execFile("git", ["-C", unit.dir, "ls-files", "-m", "-d", "-o", "-t", "-z", "--exclude-standard"], {
          timeout: 20_000,
          maxBuffer: 16 * 1024 * 1024,
        })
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
        const { stdout } = await execFile(
          "find",
          [path.join(root, name), "(", ...TREE_DIRS.flatMap((d) => ["-name", d]), ")", "-prune", "-o", "-newer", P.stamp, "-print", "-quit"],
          { timeout: FIND_TIMEOUT, maxBuffer: 1024 * 1024 },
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

  const tick = async (): Promise<void> => {
    await writeWatchdog(root)
    if (chain) {
      await writeHealth(root).catch(() => undefined)
      return
    }
    const status = await readStatus(root).catch(() => null)
    const ceiling = (status?.age_seconds ?? 0) * 1000 > FORCE_SCAN_CEILING_MS
    const dirty = await isDirty().catch(() => true)
    if (dirty || ceiling) await run(dirty ? "dirty" : "ceiling")
    else await writeHealth(root).catch(() => undefined)
  }

  const schedule = (ms: number): void => {
    if (disposed) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      void run("event")
    }, ms)
    timer.unref()
  }

  // Liveness first, so the health file written by the first scan can already
  // see an alive watchdog.
  void writeWatchdog(root).then(() => writeHealth(root).catch(() => undefined))

  // Kick the first scan off but do NOT await it: a cold scan of a large
  // multi-repo workspace takes seconds, and blocking setup() past opencode's
  // activation budget fails the whole location's plugin set. The scaffold is
  // already on disk and dev/.tree-health.json reports stale until it lands.
  void run("initial")

  interval = setInterval(() => void tick(), SCAN_INTERVAL_MS)
  interval.unref()

  return {
    root,
    refs: 0,
    run,
    tick,
    schedule,
    dispose: () => {
      disposed = true
      if (timer) clearTimeout(timer)
      timer = null
      if (interval) clearInterval(interval)
      interval = null
    },
  }
}

/* ---------------------------------------------------------------- helpers */

type ScanUnits = {
  rootIsRepo: boolean
  units: { name: string; dir: string }[]
  others: string[]
  rootFiles: string[]
}

/** Minimal re-scan for the dirty check; generation lives in lib/tree-map.mjs. */
async function scanUnits(root: string): Promise<ScanUnits> {
  if (await exists(path.join(root, ".git"))) {
    return { rootIsRepo: true, units: [{ name: path.basename(root), dir: root }], others: [], rootFiles: [] }
  }
  const entries = await fs.readdir(root, { withFileTypes: true })
  const units: { name: string; dir: string }[] = []
  const others: string[] = []
  const rootFiles: string[] = []
  for (const e of entries) {
    if (e.name.startsWith(".")) continue
    if (e.name === DEV) continue
    const full = path.join(root, e.name)
    if (e.isDirectory()) {
      if (await exists(path.join(full, ".git"))) units.push({ name: e.name, dir: full })
      else others.push(e.name)
    } else if (e.isFile()) {
      rootFiles.push(e.name)
    }
  }
  return { rootIsRepo: false, units, others, rootFiles }
}

function execFile(file: string, args: string[], opts: { timeout?: number; maxBuffer?: number }) {
  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    const child = execFileCb(file, args, { encoding: "utf8", ...opts }, (err, stdout, stderr) => {
      if (err) reject(err)
      else resolve({ stdout, stderr })
    })
    child.unref()
  })
}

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

/* ------------------------------------------------------------- MCP setup */

async function registerMcp(ctx: Plugin.Context, root: string): Promise<void> {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const script = path.join(here, "..", "mcp", "tree-map-mcp.mjs")
  if (!(await exists(script))) {
    console.error(`[dev-workspace] MCP server missing at ${script} — the tree map will only refresh on events. Re-run install.sh.`)
    return
  }
  const node = process.env.DEV_TREE_NODE || "node"
  try {
    await ctx.mcp.transform((editor) => {
      editor.set("devtree", {
        type: "local",
        command: [node, script, "--root", root],
        codemode: false,
        protocol: "legacy",
        timeout: {
          startup: 15_000,
          catalog: 15_000,
          execution: 120_000,
        },
      })
    })
  } catch (err) {
    // A failed MCP registration must not take the watchdog down with it: the
    // event-driven path still works, only the on-demand repair is missing.
    console.error(`[dev-workspace] could not register the devtree MCP server: ${err instanceof Error ? err.message : err}`)
  }
}
