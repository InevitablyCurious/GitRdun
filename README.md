# GitRdun

**A delegation loop for [opencode](https://opencode.ai).**

One agent plans. It never touches the work — it dispatches other agents, reads
their summaries, and decides when to commit. The agents doing the work write
what they learn into a `dev/` folder inside your repository, so the reasoning
survives compaction, restarts, and the next session.

It is not a coding agent. It is a way to keep an agent's context small enough to
stay useful while the actual work happens somewhere else.

---

## The idea

A single agent doing a big task drowns. Every file it reads, every failed build,
every wrong turn stays in its context and crowds out the next decision.

So the planner is stripped down to almost nothing: it can dispatch, it can
decide, and it can read summaries. It cannot edit a file or run a command. The
detail lives in short-lived worker agents whose context is thrown away when they
finish — and whatever they learned that matters is written to disk instead.

Three rules do most of the work:

1. **The planner never touches the work.** Not a one-line fix, not a typo. Every
   change goes through a worker, enforced by the permission system, not by good
   behaviour.
2. **Detail climbs only as a summary.** Workers return findings; the planner sees
   digests. Report bodies never enter its window.
3. **Anything that must survive goes to disk.** Reports, the current state, the
   code map. Chat is treated as volatile.

---

## What happens when you open a repository

The plugin creates a `dev/` folder the first time opencode loads in a project —
no config, no init command:

```
dev/
├── .gitignore              ← keeps all of this out of git
├── SESSIONCONTINUANCE.md   ← where things stand, one line per topic
├── directive.md            ← the current instruction, persisted to disk
├── reports/                ← one report per task: what, why, how, verification
├── runs/                   ← logs and pidfiles for long jobs
├── shots/                  ← screenshots of rendered surfaces
├── TREE-FILE.md            ← index of the code map
├── TREE-FILE-<name>.md     ← the map itself, split so it stays readable
├── TREE-MD.md              ← index of the documentation map
├── TREE-MD-<name>.md
├── .tree-health.json       ← derived freshness (map timestamp, not process memory)
├── .tree-watchdog.json     ← liveness of the background watchdog
├── .tree-scan-stamp        ← last scan metadata
└── .tree.lock              ← cross-process scan lock
```

It works in a single-repo project and in a multi-repo workspace. It never
overwrites anything: if `dev/` already exists, it only adds what is missing.

---

## Refreshing the map

The map is written by two paths that share one generator (`lib/tree-map.mjs`):

1. **The watchdog** — a plugin running in the opencode server. It rescans on
   file-change and session-idle events, re-checks every 60 seconds, and forces a
   scan every 10 minutes.
2. **The `devtree` MCP server** — on demand, from any agent:
   - `devtree_status` — reads the map's own `generated:` stamp. Never scans.
     Returns `stale`, `ok`, `age_seconds`, `slices`, and whether the watchdog
     is alive.
   - `devtree_refresh` — a full rescan **if the map is older than five minutes**
     (or unhealthy), a no-op otherwise. Pass `force: true` to always rescan.

A map older than five minutes is stale by definition. The agents call
`devtree_status` before trusting the maps and `devtree_refresh` when it reports
stale — so a missed event or a dead watchdog is repaired by the next agent that
touches the map, instead of silently poisoning its plan.

Both paths take `dev/.tree.lock`, so they never interleave, and every file is
written atomically. Freshness is derived from the files, never from a process's
memory, so the two writers cannot disagree.


---

## The six tiers

| Agent | Role | Spawned by |
|---|---|---|
| `deepseek-manager` | Plans, dispatches, decides commits. Reads only the continuance, the directive, and report summaries. **Cannot edit or run commands.** | you |
| `deepseek-orchestrator` | One per task. Runs gather → implement, writes the report, returns one distilled summary. | manager |
| `deepseek-gather` | Read-only. Charts a surface before it is changed. Findings in chat, never writes. | manager or orchestrator |
| `deepseek-implement` | One small, self-contained change. Builds, tests, reports verbatim output, stops before commit. | orchestrator |
| `deepseek-document-master` | Owns the docs. Verifies doc claims against the code and reconciles them. | manager |
| `deepseek-poller` | Watches one long-running job, kills it on a hang. | manager or orchestrator |

You only ever talk to the manager.

---

## A task, end to end

1. You describe what you want to the **manager**.
2. It writes a dispatch brief and hands it to one **orchestrator**.
3. The orchestrator reads the code map index, sends **gather** children to chart
   the parts it needs, and writes a report.
4. It splits the work into chunks and sends **implement** children at them.
5. The implement children build, test, and report the exact pass/fail lines.
6. The orchestrator appends the results to the report and returns a summary.
7. The manager decides on the commit and hands it to a fresh orchestrator.
8. At the end, the **document-master** brings the docs and
   `SESSIONCONTINUANCE.md` back in line with what actually changed.

---

## Design notes worth knowing

These are the parts that turned out to matter, in rough order of how much they
changed the behaviour of the thing.

**The fence is permissions, not instructions.** The manager is *denied* `edit`,
`write` and nearly all of `bash` at the permission layer. Telling a model "don't
touch the files" is a request; removing the tool is a guarantee. The same trick
is used everywhere: gathers deny `edit` entirely, implements are denied the
session state files, and every agent is denied writing to `AGENTS.md`.

**Exactly one writer per artifact.** The orchestrator is the only thing that may
write a report — implement workers hand their section up in chat and the
orchestrator records it. The document-master is the only thing that may write
`SESSIONCONTINUANCE.md`. Two writers to one file is how a record quietly becomes
two contradictory records.

**The map is structure only, never contents.** It lists file and directory names
with counts. It exists so that planning costs one read instead of a dozen `find`
calls, and so a planner can decide which worker owns which slice without
reading any code.

**The map is split because a whole map is unreadable.** The first version was a
single file. On a real multi-repo workspace it reached a megabyte — more tokens
than any model's context window, for a file the orchestrator was instructed to
read first. It is now an index plus slices, each bounded, and a worker reads the
index and then only the slice for the part it is changing.

**Findings are gated, not harvested.** Workers may volunteer a "hard-won" note —
something that cost them a wrong turn to learn. The orchestrator citation-checks
every one and forwards almost none. Most tasks produce zero. An invented finding
is worse than a missing one, so the channel is deliberately narrow.

**Compaction does not lose the thread.** When the conversation is compacted, a
hook re-injects the paths to the durable state — the continuance, the directive,
the reports, the maps. The summary can be lossy because the pointers are not.

**Bootstrap is structural, not path-based.** The plugin decides whether to act
by asking "is this project a git repo, does it have `AGENTS.md`, does it already
have `dev/`?" — never by matching a hardcoded directory. The same rule makes it
work in a monorepo and stay inert when you open opencode in your downloads
folder.

**The first scan does not block startup.** Creating `dev/` is instant; building
the map runs in the background. `dev/.tree-health.json` says `ok: false` until
the first scan lands, so a reader can always tell whether the map is ready
rather than reading a stale one.

**Secrets stay out of the record.** Workers are forbidden from putting raw keys,
tokens, plaintext or ciphertext into a report — sizes only. `AGENTS.md` is
read-only to every tier: if the canon is wrong, the loop escalates instead of
editing it.

---

## Install

Requires `opencode` 2.x on your `PATH`, `git`, and `node` 18+ (the `devtree`
MCP server is a plain node script — set `DEV_TREE_NODE` to an absolute binary if
`node` is not on the PATH opencode inherits). Tested on opencode 2.2.5, macOS
and Linux.

```sh
git clone https://github.com/InevitablyCurious/GitRdun ~/GitRdun
~/GitRdun/install.sh
```

Then:

1. run `opencode`
2. choose **`deepseek-manager`** as your primary agent
3. open any repository — a `dev/` folder appears

`install.sh` **symlinks** the agents and plugins into `~/.config/opencode`, so
`git pull` is the whole update path. Existing files with the same names are
moved aside as `*.bak-<timestamp>`, never deleted. Nothing is written into
`opencode.json`; local plugins load automatically.

On Windows, use `--copy` (or WSL) since symlinks need elevation:

```sh
~/GitRdun/install.sh --copy
```

### Update

```sh
cd ~/GitRdun && git pull
```

With `--copy`, re-run `install.sh` afterwards.

### Uninstall

```sh
~/GitRdun/uninstall.sh
```

Removes only symlinks pointing back into this repo, and only copies that are
byte-identical. Anything you edited yourself is left alone.

---

## Point it at your models

Every agent pins its model on the `model:` line in its frontmatter:

```yaml
model: orcarouter/deepseek/deepseek-v4.1-flash-1017
```

Those are the models this loop was built and tuned against, and **they are not
portable**. If you do not have that provider, change the line at the top of each
file in `agents/`.

The tiers are not equal, and the split is deliberate:

- **orchestrator, document-master** — heavy reasoning, few calls. Use your
  strongest model.
- **manager** — plans and dispatches, moderate.
- **gather, implement, poller** — many small calls. Use something cheap and fast;
  this is where the cost is.

---

## Honest limitations

- **The models are pinned to one provider.** See above. Changing them is a
  five-line edit, not a config system.
- **It expects a human.** The loop escalates design decisions, locked choices
  and commit approval to "the operator" — you. It will stop and wait.
- **`dev/` grows.** Reports accumulate by design; that is the memory. Prune it
  when it gets noisy.
- **It is opinionated.** The manager is deliberately crippled. If you want an
  agent that just does the work, use opencode's normal agents.
- **This is a working system, not a framework.** There is no plugin API for new
  tiers, no config schema, no test suite. It is six prompt files, two plugins,
  one shared generator and one MCP server that are known to work together.

---

## License

MIT — see [LICENSE](LICENSE).
