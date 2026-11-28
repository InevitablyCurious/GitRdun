# Changelog

Notable changes to GitRdun. Dates are local to the commit. No releases are
tagged; entries are ordered newest first.

## Unreleased

### Added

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

- `plugin/dev-workspace.ts` now owns only the runtime (bootstrap, dirty check,
  debounce, 60-second watchdog, 10-minute ceiling) and registers the MCP server.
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
