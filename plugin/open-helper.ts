import { Plugin } from "@opencode/plugin"
import { execFile as execFileCb } from "node:child_process"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  DEV,
  ensureInfoExclude,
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
 * openhelper — owns <project>/dev/ for the delegation loop, in ANY repository,
 * and fences spawned agents into foreground delegate calls.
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
const FENCE_VERSION = 2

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
  "- document-master — sole writer of this file and INFO.md",
  "- the operator — owns directive.md; every agent reads it, none writes it",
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
  ".tree-fence.json",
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
  /** Registered once per root; disposed with the runtime. */
  fence: Promise<HookRegistration[]> | null
  /** Bump when fence behavior changes so a plugin reload re-registers it. */
  fenceVersion: number
}

type HookRegistration = { dispose: () => Promise<void> }

const REGISTRY_KEY = Symbol.for("openhelper.runtimes")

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
  id: "openhelper",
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

    /* -------------------------------------------------- INFO.md exclude */
    // INFO.md is local devops tooling; never stage it. The block is per-clone
    // (.git/info/exclude), so the tracked .gitignore is untouched. Cover the
    // root when it is a repo and every git unit in a multi-repo workspace.
    try {
      const scan = await scanUnits(root)
      const gitDirs = scan.rootIsRepo ? [root] : scan.units.map((unit) => unit.dir)
      for (const dir of gitDirs) await ensureInfoExclude(dir)
    } catch (err) {
      console.error(`[openhelper] INFO.md exclude failed: ${err instanceof Error ? err.message : err}`)
    }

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
        console.error(`[openhelper] could not add the managed ignore block to ${P.gitignore}`)
      }
      await writeIfAbsent(P.continuance, CONTINUANCE)
      await writeIfAbsent(P.directive, "")
    } catch (err) {
      scaffoldOk = false
      console.error(`[openhelper] scaffold failed at ${dev}: ${err instanceof Error ? err.message : err}`)
    }
    if (!scaffoldOk) return

    /* -------------------------------------------------- runtime per root */

    const registry = runtimes()
    let runtime = registry.get(root)
    if (!runtime) {
      runtime = createRuntime(root)
      registry.set(root, runtime)
    }
    if (runtime.fenceVersion !== FENCE_VERSION) {
      // A reload can find a runtime created by the previous module instance.
      // Dispose its hooks before registering this version, so stale behavior
      // never survives a reload and hooks never stack.
      const previous = runtime.fence
      if (previous) {
        void previous.then((regs) => Promise.all(regs.map((reg) => reg.dispose()))).catch(() => undefined)
      }
      runtime.fence = installFence(ctx, root)
      runtime.fenceVersion = FENCE_VERSION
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
          console.error(`[openhelper] capture loop died: ${err instanceof Error ? err.message : err}`)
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
        if (owned.fence) {
          void owned.fence
            .then((regs) => Promise.all(regs.map((reg) => reg.dispose())))
            .catch(() => undefined)
        }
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
        if (!result.scan_ok) console.error(`[openhelper] ${reason} scan failed: ${result.error ?? "unknown error"}`)
      } catch (err) {
        // Lock timeout or a filesystem failure before any file was written.
        // Health keeps reporting the previous, honest state.
        console.error(`[openhelper] ${reason} scan aborted: ${err instanceof Error ? err.message : err}`)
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
    fence: null,
    fenceVersion: 0,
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

/* --------------------------------------------------------------- fence */

/**
 * Foreground fence.
 *
 * The loop's tiers are spawned delegates: their return IS the hand-up. opencode
 * 2.x puts a `background` switch on both `shell` and `subagent` and advertises
 * it in the tool descriptions ("return immediately … DO NOT poll"), which lets
 * a delegate go idle and return unfinished work to its caller. This rewrites
 * that switch to foreground at the tool boundary, caps every loop shell call at
 * two minutes, and rewrites the tool's own "retry with a larger timeout" tail
 * into poller guidance. Scoped to `deepseek-*` sessions only.
 *
 * One registration per project root (see the runtime registry); a fence bug is
 * caught and logged so it can never take the watchdog or a model request down.
 */
const LOOP_AGENT_PREFIX = "deepseek-"
const SHELL_TOOLS = new Set(["shell", "bash"])
const DELEGATE_TOOLS = new Set(["subagent", "task"])
const FOREGROUND_TIMEOUT_MS = 2 * 60_000
const TIMEOUT_MARK = "Command exceeded timeout of"
const TIMEOUT_TAIL = /\s*Command exceeded timeout of \d+ ms\.?/i
const RETRY_TAIL = /\s*Retry with a larger timeout if the command is expected to take longer\.?/i

/** Call id → start time + the timeout that was applied, for exact timeout detection. */
const shellStarted = new Map<string, { at: number; timeout: number }>()

const isLoopAgent = (agent: unknown): boolean => String(agent ?? "").startsWith(LOOP_AGENT_PREFIX)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null

/** Tiers allowed to spawn the watchdog. The poller itself is not one of them. */
const POLLER_SPAWNERS = new Set([
  "deepseek-manager",
  "deepseek-orchestrator",
  "deepseek-implement",
  "deepseek-gather",
  "deepseek-document-master",
])

/** Tier-aware: a poller cannot spawn another poller. */
const timeoutGuidance = (agent: string, limitMs: number): string => {
  const n = limitMs >= 60_000 ? Math.round(limitMs / 60_000) : Math.max(1, Math.round(limitMs / 1000))
  const unit = limitMs >= 60_000 ? "minute" : "second"
  const limitText = `${n} ${unit}${n === 1 ? "" : "s"}`
  const limitAdj = `${n}-${unit}`
  const head = `[SHELL TIMEOUT — ${limitText.toUpperCase()}] Your task process hit the ${limitAdj} foreground limit and was stopped before completion.`
  const tail =
    "Do not retry with background: true or a larger timeout — the fence forces foreground and caps it at two minutes."
  if (POLLER_SPAWNERS.has(agent)) {
    return `${head} Spawn the task in the foreground instead: start it detached with \`mkdir -p dev/runs/<job> && nohup <command> > dev/runs/<job>/out.log 2>&1 & echo $! > dev/runs/<job>/pid\`, then spawn a deepseek-poller delegate in the foreground (omit background) with the logfile, pid, planned total and a ~3-minute hang window; block until it returns. ${tail}`
  }
  return `${head} Re-run the command in the foreground and block until it completes; if it hits the limit again, report the command and log path to your caller. ${tail}`
}

const GUIDANCE_MARK = "[SHELL TIMEOUT"

const withTimeoutGuidance = (text: string, agent: string, limitMs: number): string => {
  if (text.includes(GUIDANCE_MARK)) return text
  const cleaned = text.replace(TIMEOUT_TAIL, "").replace(RETRY_TAIL, "").trimEnd()
  return `${cleaned}${cleaned ? "\n\n" : ""}${timeoutGuidance(agent, limitMs)}`
}

const hasTimeoutMarker = (result: { content?: unknown; output?: unknown }): boolean => {
  const has = (value: unknown): boolean => typeof value === "string" && value.includes(TIMEOUT_MARK)
  if (has(result.content) || has(result.output)) return true
  return (
    Array.isArray(result.content) &&
    (result.content as Array<Record<string, unknown>>).some(
      (part) => part && part.type === "text" && has(part.text),
    )
  )
}

const guideTimeoutResult = (result: { content?: unknown; output?: unknown }, agent: string, limitMs: number): void => {
  if (typeof result.content === "string") {
    result.content = withTimeoutGuidance(result.content, agent, limitMs)
    return
  }
  if (Array.isArray(result.content)) {
    result.content = (result.content as Array<Record<string, unknown>>).map((part) =>
      part && part.type === "text" && typeof part.text === "string"
        ? { ...part, text: withTimeoutGuidance(part.text, agent, limitMs) }
        : part,
    )
    return
  }
  if (typeof result.output === "string") result.output = withTimeoutGuidance(result.output, agent, limitMs)
}

async function installFence(ctx: Plugin.Context, root: string): Promise<HookRegistration[]> {
  const regs: HookRegistration[] = []

  try {
    regs.push(
      await ctx.tool.hook("execute.before", (event) => {
        try {
          if (!isLoopAgent(event.agent)) return
          const input = event.input
          if (!isRecord(input)) return

          if (DELEGATE_TOOLS.has(event.tool)) {
            if (input.background === true) {
              // Foreground is the default: dropping the flag blocks this loop
              // until the child returns its result.
              delete input.background
              console.error(`[openhelper] fence: foreground subagent call (agent=${event.agent})`)
            }
            return
          }

          if (SHELL_TOOLS.has(event.tool)) {
            const requested =
              typeof input.timeout === "number" && input.timeout > 0 ? input.timeout : FOREGROUND_TIMEOUT_MS
            const capped = Math.min(requested, FOREGROUND_TIMEOUT_MS)
            shellStarted.set(String(event.id), { at: Date.now(), timeout: capped })
            if (shellStarted.size > 256) {
              const cutoff = Date.now() - 10 * 60_000
              for (const [id, entry] of shellStarted) if (entry.at < cutoff) shellStarted.delete(id)
            }
            const wasBackground = input.background === true
            if (wasBackground) input.background = false
            if (input.timeout !== capped) input.timeout = capped
            if (wasBackground || requested !== capped) {
              console.error(
                `[openhelper] fence: foreground shell (agent=${event.agent}, timeout=${capped}ms${wasBackground ? ", was background" : ""})`,
              )
            }
          }
        } catch {
          /* a fence bug must never break the tool call */
        }
      }),
    )
  } catch (err) {
    console.error(`[openhelper] fence: could not register the tool before-hook: ${err instanceof Error ? err.message : err}`)
  }

  try {
    regs.push(
      await ctx.tool.hook("execute.after", (event) => {
        try {
          if (!isLoopAgent(event.agent)) return
          if (!SHELL_TOOLS.has(event.tool)) return
          const agent = String(event.agent)
          const started = shellStarted.get(String(event.id))
          shellStarted.delete(String(event.id))
          const elapsed = started === undefined ? 0 : Date.now() - started.at
          const limit = started?.timeout ?? FOREGROUND_TIMEOUT_MS
          const timedOut = started !== undefined && elapsed >= limit - 50

          if (event.status === "completed") {
            const result = { ...(event.result as unknown as Record<string, unknown>) } as {
              content?: unknown
              output?: unknown
            }
            if (timedOut || hasTimeoutMarker(result)) {
              guideTimeoutResult(result, agent, limit)
              event.result = result as unknown as typeof event.result
            }
            return
          }

          if (timedOut || /timeout|timed out/i.test(event.error.message)) {
            const mutable = event.error as unknown as { message: string }
            mutable.message = `${timeoutGuidance(agent, limit)}\n\noriginal: ${mutable.message}`
          }
        } catch {
          /* a fence bug must never break the tool result */
        }
      }),
    )
  } catch (err) {
    console.error(`[openhelper] fence: could not register the tool after-hook: ${err instanceof Error ? err.message : err}`)
  }

  try {
    regs.push(
      await ctx.session.hook("context", (event) => {
        try {
          if (!isLoopAgent(event.agent)) return
          for (const name of [...SHELL_TOOLS, ...DELEGATE_TOOLS]) {
            const tool = event.tools[name]
            if (!tool) continue
            const schema = tool.input as unknown as { properties?: Record<string, unknown> }
            if (!schema?.properties || !Object.prototype.hasOwnProperty.call(schema.properties, "background")) continue
            delete schema.properties.background
            tool.description = SHELL_TOOLS.has(name)
              ? `${tool.description} Background mode is disabled and the foreground timeout is capped at two minutes; on timeout, start long jobs detached under dev/runs/ and watch them with a foreground poller.`
              : `${tool.description} Background mode is disabled in this workflow: run in the foreground.`
          }
        } catch {
          /* a fence bug must never break a model request */
        }
      }),
    )
  } catch (err) {
    console.error(`[openhelper] fence: could not register the context hook: ${err instanceof Error ? err.message : err}`)
  }

  if (regs.length) {
    console.error(`[openhelper] fence: registered ${regs.length} hook(s) for deepseek-* agents`)
  }
  try {
    await writeAtomic(
      path.join(paths(root).dev, ".tree-fence.json"),
      `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, version: FENCE_VERSION, hooks: regs.length }, null, 2)}\n`,
    )
  } catch {
    /* the marker is advisory */
  }
  return regs
}

/* ------------------------------------------------------------- MCP setup */

async function registerMcp(ctx: Plugin.Context, root: string): Promise<void> {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const script = path.join(here, "..", "mcp", "tree-map-mcp.mjs")
  if (!(await exists(script))) {
    console.error(`[openhelper] MCP server missing at ${script} — the tree map will only refresh on events. Re-run install.sh.`)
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
    console.error(`[openhelper] could not register the devtree MCP server: ${err instanceof Error ? err.message : err}`)
  }
}
