# Changelog

Notable changes to GitRdun. Dates are local to the commit. No releases are
tagged; entries are ordered newest first.

## Unreleased

### Added

- **`INFO.md` — volatile hard-won knowledge.** Findings that clear the
  orchestrator's filter are persisted by `document-master` into `INFO.md` at the
  root of each top-level unit they touch, duplicated verbatim when a finding
  spans units. `orchestrator`, `implement` and `gather` read the relevant
  `INFO.md` in full before acting, then validate entries only on touch — never by
  audit — surfacing `INFO-CORRECTION` blocks that the document-master applies and
  prunes in the same loop-end pass. The orchestrator's report gains a `HARD-WON`
  trailer, and the loop-end document-master gate now fires for findings on
  research-only loops.
- **OpenHelper foreground fence** (`plugin/open-helper.ts`, renamed from
  `dev-workspace.ts`): for `deepseek-*` agents, `tool.execute.before` rewrites
  `background: true` to foreground on `shell` and `subagent`, caps every shell
  call at two minutes, and the `session.context` hook removes the `background`
  option from the schema the model sees. On a timeout, `tool.execute.after`
  replaces the tool's "retry with a larger timeout" tail with tier-aware
  guidance: the tier starts the job detached under `dev/runs/` and spawns a
  foreground `deepseek-poller`; only the poller itself, which cannot spawn,
  reports upward. `deepseek-implement`, `deepseek-gather` and
  `deepseek-document-master` may now spawn `deepseek-poller`, so the loop needs
  `experimental.subagent_depth >= 3` (manager → orchestrator → implement →
  poller). A spawned delegate can no longer return to its caller before its
  work does. The fence is registered once per project root and disposed with the
  watchdog; a fence error is logged and cannot take the tree map down.
- **`devtree` MCP server** (`mcp/tree-map-mcp.mjs`) — a stdio server exposing two
  tools:
  - `devtree_status` — reports `stale`, `ok`, `age_seconds`, `slices` and whether
    the watchdog is alive. Reads the map's own `generated:` stamp; never scans.
  - `devtree_refresh` — rescans only when the map is older than five minutes or
    unhealthy; `force: true` always rescans. Works with no help from the plugin
    process, so a dead watchdog is repairable instead of permanent.
- **Shared generator** (`lib/tree-map.mjs`) imported by both the plugin and the
  MCP server, so the two writers cannot drift. A hand-written
  `lib/tree-map.d.mts` keeps it typed for the TypeScript plugin.
- **Cross-process scan lock** (`dev/.tree.lock`); locks held by a dead PID are
  stolen immediately rather than blocking the next refresh.
- **`dev/.tree-watchdog.json`** — written only by the watchdog, so "the map is
  stale" and "the watchdog is dead" stay distinguishable.
- Five-minute staleness contract, stated in both map indices and in the MCP
  server's initialization instructions.

### Changed

- **`INFO.md` is local, gitignored devops tooling.** The OpenHelper plugin adds
  a managed `INFO.md` exclude to each repo's `.git/info/exclude` (and each unit
  in a multi-repo workspace); no tier stages or commits it. The reports and
  continuance remain the durable store.
- **Permission surfaces are now explicit per tier.** The poller gets only
  `tail`/`ps`/`wc`/`pgrep`/`kill`/`sleep`/read-only `docker ps`; the
  document-master is docs-only with a read-only shell; the implement denies
  `AGENTS.md`, `INFO.md`, reports, continuance, `directive.md`, `DECISIONS.md`
  and `TREE-*` at the edit and shell layers and denies `git push`; the
  orchestrator stays read-only. `directive.md` is operator-owned and read-only
  to every tier.
- **Delegate recovery is fixed.** The lookup now uses the live `session_v2`
  table and matches both the bare dispatch title and the `(@agent subagent)`
  form; the old `session` table has not been written since 2026-10-05.
- **The delegate `*-LEDGER.md` artifact is removed.** Recovery relies on
  OpenCode's session resume and the report.
- **The manager gains three gates:** a session-start context-enrichment gate
  (gather-first), a canon/mandate conflict gate that pauses before dispatch, and
  a post-commit docs commit for document-master changes.
- **Weekly permission calibration.** A gitignored `reports/` directory holds a
  scheduled `build`-agent audit of `permission.rejected` events; see
  `calibration/PROMPT.md` and `scripts/install-calibration.sh`.
- The tree-map plugin is now **OpenHelper** (`plugin/open-helper.ts`, id
  `openhelper`); `install.sh` removes the old `dev-workspace.ts` symlink so an
  upgraded install loads it once.
- `plugin/open-helper.ts` (formerly `dev-workspace.ts`) now owns the runtime
  (bootstrap, dirty check, debounce, 60-second watchdog, 10-minute ceiling) and
  registers the MCP server.
- Freshness and health are derived from the files, never from process memory, so
  the plugin and the MCP always agree.
- One refcounted runtime and interval per project root.
- Manager, orchestrator and document-master now check freshness before trusting
  the maps: the manager calls `devtree_status` then `devtree_refresh`; the other
  two call `devtree_refresh` before their first map read.
- A stale map is repairable; only a map that cannot be refreshed escalates.
- `install.sh` / `uninstall.sh` handle `lib/` and `mcp/`, and installation now
  requires `node` (or `DEV_TREE_NODE` pointing at one).
- The compaction anchor mentions the `devtree` pair and says the operator, not a
  personal name.

### Fixed

- The orchestrator was told to emit a `SESSIONCONTINUANCE.md` pointer in a shape
  "owned by" `deepseek-document-master.md`, but the shape was never given to it,
  so it invented one. The pointer format is now canonical and inline: one
  pipe-delimited `STATUS <topic> | report:<path> | commit:<state> | live:<y|n>`
  line per topic (plus `DRIFT <what drifted> | report:<path>` for an open fork),
  defined with its validation regex in `deepseek-document-master.md`, inlined in
  the orchestrator and manager prompts, and validated by the document-master as
  the sole writer and validator.
- Spawned delegates could background a `subagent` or `shell` call and return to
  their caller with the work unfinished. The OpenHelper fence now forces
  foreground for `deepseek-*` agents, caps shell calls at two minutes, and
  returns tier-aware timeout guidance instead of the tool's "retry with a larger
  timeout" advice.
- A plugin reload could keep hooks registered by the previous module. The fence
  now carries a version and disposes/re-registers when it changes; a
  `dev/.tree-fence.json` marker records the loaded version and hook count.
- A second `setup()` for the same root could clear the only watchdog interval,
  leaving that project with no periodic scan until restart.
- Health reported `"stale: last scan failed"` when only the documentation map
  failed, even though the structure map was fresh.
- Slugged slice names could collide (`docs/foo` vs `docs-foo`), silently
  overwriting one scope; every slice name is now unique.
- Stale-slice cleanup aborted on the first `ENOENT`; removal is forced and
  per-file.
- The map described its own state (`dev/.tree.lock` and friends); owned
  artifacts are now excluded without hiding a real `dev/` source directory.
- A directory with more than 80 files rendered as `(N files)` with no file
  names at all; file names are now listed (capped) and only subdirectories are
  summarised.
- Killing the MCP server mid-scan left a lock that blocked the next refresh for
  30 seconds; the server now drains in-flight work on shutdown and removes only
  its own lock.

## 2026-11-27

### Fixed

- Manager prompt defects that cost turns: the `AGENTS.md` existence probe (the
  file is already injected into the system prompt) and report naming/placement
  (the manager no longer names or places reports; the orchestrator states the
  precedence once).

## 2026-11-26

### Added

- Initial repo-agnostic delegation loop for opencode: six agent tiers
  (`manager`, `orchestrator`, `gather`, `implement`, `document-master`,
  `poller`), the `dev/` workspace scaffold, the split code/documentation maps,
  and the compaction anchor.
