#!/usr/bin/env node
/**
 * devtree MCP server — the on-demand control surface for the dev/ tree map.
 *
 * Why this exists: the dev-workspace plugin generates the map on events and a
 * 60s watchdog, and that is usually enough — but when an event is missed or the
 * watchdog dies, an agent reads a stale map with no way to fix it. This server
 * gives every agent an explicit, permissioned action:
 *
 *   devtree_status   read freshness (no scan, cheap)
 *   devtree_refresh  rescan if the map is older than 5 minutes (or force)
 *
 * It imports the SAME generator as the plugin (lib/tree-map.mjs) and takes the
 * same on-disk lock, so the two callers cannot drift and cannot interleave.
 * It works even when the plugin's watchdog is dead, which is the whole point.
 *
 * Transport: classic MCP over stdio (`protocol: "legacy"` in the server config),
 * newline-delimited JSON-RPC 2.0. Nothing is ever written to stdout except a
 * protocol message; diagnostics go to stderr.
 *
 *   node mcp/tree-map-mcp.mjs --root /path/to/project
 */

import { promises as fs, readFileSync, rmSync } from "node:fs"
import path from "node:path"
import readline from "node:readline"
import { STALE_MS, readStatus, regenerate } from "../lib/tree-map.mjs"

const VERSION = "1.0.0"
const SERVER_NAME = "devtree"
const LOCK = path.join("dev", ".tree.lock")

const INSTRUCTIONS = [
  "devtree owns dev/TREE-FILE.md (repo structure) and dev/TREE-MD.md (documentation index) for this project.",
  "Call devtree_status before you rely on either map. It reports stale, age_seconds, ok and whether the watchdog is alive; it does not scan.",
  "If stale is true, ok is false, or the map is missing, call devtree_refresh once. It is a no-op when the map is under five minutes old unless you pass force:true. Then read the index and only the slices your task owns.",
  "Never read or repair dev/.tree-health.json by hand — devtree_status is the same information, derived from the map itself.",
].join("\n")

/* ---------------------------------------------------------------- argv */

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`)
  if (i === -1) return fallback
  const v = process.argv[i + 1]
  return v && !v.startsWith("--") ? v : fallback
}

const ROOT = path.resolve(arg("root", process.cwd()))

/* ---------------------------------------------------------------- tools */

const TOOLS = [
  {
    name: "status",
    description:
      "Report whether dev/TREE-FILE.md and dev/TREE-MD.md are fresh. Cheap: reads the map's own `generated:` stamp, never scans. Returns ok, stale, age_seconds, slices, watchdog liveness and a one-line message.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "refresh",
    description:
      "Regenerate dev/TREE-FILE*.md and dev/TREE-MD*.md if the map is older than five minutes or unhealthy, then return the new status. Pass force:true to rescan regardless of age. Takes as long as a full scan (milliseconds to a few seconds).",
    inputSchema: {
      type: "object",
      properties: {
        force: {
          type: "boolean",
          description: "Rescan even when the map is already fresh.",
        },
      },
      additionalProperties: false,
    },
  },
]

function ago(seconds) {
  if (seconds === null || seconds === undefined) return "unknown age"
  if (seconds < 60) return `${seconds}s ago`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m${seconds % 60}s ago`
  return `${Math.floor(seconds / 3600)}h ago`
}

function summarise(s) {
  const wd = s.watchdog ? `watchdog ${s.watchdog.alive ? "alive" : "DEAD"} (${ago(s.watchdog.age_seconds)})` : "watchdog unknown"
  return [
    `${s.stale ? "STALE" : "FRESH"} · ${s.ok ? "ok" : "NOT OK"} · generated ${s.generated ?? "(none)"} (${ago(s.age_seconds)})`,
    `${s.slices} slice(s) · ${wd} · stale after ${s.stale_after_seconds}s`,
    s.message,
  ].join("\n")
}

function json(value) {
  return JSON.stringify(value, null, 2)
}

async function toolStatus() {
  const s = await readStatus(ROOT)
  return {
    text: `${summarise(s)}\n\n${json({
      ok: s.ok,
      stale: s.stale,
      generated: s.generated,
      age_seconds: s.age_seconds,
      stale_after_seconds: s.stale_after_seconds,
      slices: s.slices,
      watchdog: s.watchdog,
    })}`,
    isError: !s.ok,
  }
}

async function toolRefresh(args) {
  const force = args?.force === true
  const before = await readStatus(ROOT)

  if (!force && !before.stale && before.ok) {
    return {
      text: `Already fresh — no scan run.\n${summarise(before)}`,
      isError: false,
    }
  }

  const why = force ? "forced" : before.ok ? "stale" : "recovering from an unhealthy map"
  const after = await regenerate(ROOT, { reason: `mcp:${why}` })

  if (!after.scan_ok) {
    return {
      text: [
        `REFRESH FAILED after ${after.duration_ms}ms: ${after.error ?? "unknown error"}`,
        `The map now begins with WARNING. ESCALATE — do not plan against it.`,
        summarise(after),
      ].join("\n"),
      isError: true,
    }
  }

  return {
    text: `Refreshed (${why}) in ${after.duration_ms}ms.\n${summarise(after)}`,
    isError: !after.ok,
  }
}

/* ------------------------------------------------------------ transport */

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result })
}

function fail(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } })
}

async function handle(msg) {
  const { id, method, params } = msg ?? {}
  const isRequest = id !== undefined && id !== null

  switch (method) {
    case "initialize": {
      if (!isRequest) return
      const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion : "2024-11-05"
      reply(id, {
        protocolVersion: requested,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: VERSION },
        instructions: INSTRUCTIONS,
      })
      return
    }

    case "notifications/initialized":
    case "notifications/cancelled":
      return

    case "ping":
      if (isRequest) reply(id, {})
      return

    case "tools/list":
      if (isRequest) reply(id, { tools: TOOLS })
      return

    case "tools/call": {
      if (!isRequest) return
      const name = params?.name
      const args = params?.arguments ?? {}
      try {
        let out
        if (name === "status") out = await toolStatus()
        else if (name === "refresh") out = await toolRefresh(args)
        else return fail(id, -32602, `unknown tool: ${name}`)
        reply(id, {
          content: [{ type: "text", text: out.text }],
          ...(out.isError ? { isError: true } : {}),
        })
      } catch (err) {
        const text = `devtree ${name} failed: ${err instanceof Error ? err.message : String(err)}`
        process.stderr.write(`${text}\n`)
        reply(id, { content: [{ type: "text", text }], isError: true })
      }
      return
    }

    // Some clients probe these before listing tools. Answer politely.
    case "resources/list":
      if (isRequest) reply(id, { resources: [] })
      return
    case "resources/templates/list":
      if (isRequest) reply(id, { resourceTemplates: [] })
      return
    case "prompts/list":
      if (isRequest) reply(id, { prompts: [] })
      return
    case "logging/setLevel":
      if (isRequest) reply(id, {})
      return

    default:
      if (isRequest) fail(id, -32601, `method not found: ${method}`)
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })

let busy = 0
let closing = false

/**
 * Never exit mid-scan: process.exit() skips the `finally` that releases
 * dev/.tree.lock, which would block the next agent's refresh for 30 seconds.
 * Wait for in-flight work, then go.
 */
async function shutdown() {
  if (closing) return
  closing = true
  const deadline = Date.now() + 15_000
  while (busy > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
  process.exit(0)
}

// Last resort for paths that bypass shutdown() (an uncaught throw, SIGKILL is
// unrecoverable): remove only a lock this process owns.
process.on("exit", () => {
  try {
    const info = JSON.parse(readFileSync(path.join(ROOT, LOCK), "utf8"))
    if (info?.pid === process.pid) rmSync(path.join(ROOT, LOCK), { force: true })
  } catch {
    /* no lock, or not ours */
  }
})

rl.on("line", (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try {
    msg = JSON.parse(trimmed)
  } catch {
    fail(null, -32700, "parse error")
    return
  }
  busy += 1
  handle(msg)
    .catch((err) => {
      process.stderr.write(`devtree handler error: ${err instanceof Error ? err.stack : err}\n`)
      if (msg?.id !== undefined && msg?.id !== null) fail(msg.id, -32603, "internal error")
    })
    .finally(() => {
      busy -= 1
    })
})

rl.on("close", () => void shutdown())
process.on("SIGTERM", () => void shutdown())
process.on("SIGINT", () => void shutdown())

// Fail fast, loudly, on stderr — stdout belongs to the protocol.
fs.access(ROOT)
  .then(() => process.stderr.write(`[devtree] mcp ready root=${ROOT} stale_after=${STALE_MS / 1000}s\n`))
  .catch((err) => {
    process.stderr.write(`[devtree] root is not readable: ${ROOT} (${err.message})\n`)
    process.exit(1)
  })
