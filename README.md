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
   change goes through a worker, enforced by the permission layer and the role
   mandate, not by good behaviour.
2. **Detail climbs only as a summary.** Workers return findings; the planner sees
   digests. Report bodies never enter its window.
3. **Anything that must survive goes to disk.** Reports, the current state, the
   code map. Chat is treated as volatile.

---

## What happens when you open a repository

The plugin creates a `dev/` folder the first time opencode loads in a project —
no config, no init command. The plugin is **OpenHelper**
(`plugin/open-helper.ts`): the `dev/` scaffold, the tree-map watchdog and the
spawned-agent foreground fence all live there.

```
dev/
├── .gitignore              ← keeps all of this out of git
├── SESSIONCONTINUANCE.md   ← where things stand, one line per topic
├── directive.md            ← operator-owned instruction/scratch; agents read only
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
├── .tree-fence.json        ← fence registration marker (version + hook count)
└── .tree.lock              ← cross-process scan lock
```

`INFO.md` lives outside `dev/`, at the project root and at each top-level unit
root; the document-master owns it. It is local devops tooling: the plugin adds a
managed `INFO.md` exclude to each repo's `.git/info/exclude`, so it is never
staged or committed. It works in a single-repo project and in a multi-repo
workspace. It never overwrites anything: if `dev/` already exists, it only adds
what is missing.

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
| `deepseek-gather` | Read-only. Charts a surface before it is changed. Findings in chat, never writes. May spawn the poller for a long job. | manager or orchestrator |
| `deepseek-implement` | One small, self-contained change. Builds, tests, reports verbatim output, stops before commit. May spawn the poller for a long job. | orchestrator |
| `deepseek-document-master` | Owns the docs and `INFO.md`. Verifies doc claims against the code and reconciles them. May spawn gathers and the poller. | manager |
| `deepseek-poller` | Watches one long-running job, kills it on a hang. | manager, orchestrator, or a leaf |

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
   `SESSIONCONTINUANCE.md` back in line with what actually changed, and persists
   surviving hard-won findings into `INFO.md`.
9. If the document-master changed tracked files, the manager commits those docs
   in a scoped follow-up commit; the tree is never left dirty.

---

## How the loop is actually built

Six agents, one `dev/` directory, `INFO.md` at each unit root, and a set of
invariants enforced in code wherever the engine can — and in ownership rules
where it cannot. The delegation is the visible part. The fences are the design.

### The shape of a task

```mermaid
flowchart TD
  OP([operator]) -->|intent| M["manager<br/>plans · dispatches · decides commits"]
  M -->|"one brief · one task"| O["orchestrator · fresh per task<br/>owns the cascade and the report"]
  M -.->|"quick read-only fact"| G
  M -->|"session close"| DM["document-master<br/>owns the docs"]
  O -->|"chart this surface"| G["gather<br/>read-only leaf"]
  O -->|"change one chunk"| I["implement<br/>edits · builds · tests"]
  O -->|"watch a long job"| P["poller<br/>watchdog leaf"]
  G -.->|"findings + STATUS"| O
  I -.->|"hand-up + verbatim pass/fail"| O
  I ==>|"only writer of source"| SRC[("source tree")]
  O ==>|"only writer of reports"| REP[("dev/reports/")]
  DM ==>|"only writer of durable docs"| DOC[("SESSIONCONTINUANCE.md<br/>INFO.md")]
  O -->|"one distilled summary"| M
  M -->|digest| OP
```

Thin arrows are chat. Only a distillate crosses them: findings, a hand-up, a
summary plus a digest. Thick arrows are the ones that touch disk, and each
artifact has exactly one writer.

The manager is the only long-lived context in the system. Every other tier is
born for one task, does it, returns a summary, and is thrown away. That is why a
job can run for hours without the planner drowning in it — and why the reports,
not the chat, are the memory.

### Separation of powers, enforced by permissions

The manager is the only tier whose permission baseline is `"*": deny`.
Everything it may do is named explicitly. The workers are narrower than they
look: gather and orchestrator are read-only shell allowlists, the poller is a
tail/ps/kill allowlist, the document-master is docs-only with a read-only shell,
and the implement is the only tier with a broad shell because it is the sole
builder.

| Tier | May dispatch | May write | May run | Blocked at the permission layer |
|---|---|---|---|---|
| `manager` | orchestrator, gather, poller, document-master | nothing | one read-only sqlite delegate-id lookup | every edit; all other bash; all source reads; **implement** |
| `orchestrator` | gather, implement, poller | `dev/reports/**`, `dev/DECISIONS.md` | read-only bash: git inspection and reads; no builds/tests/exec/redirects/commits | any source edit; reading the continuance; running tests/benchmarks |
| `gather` | poller only | nothing | read-only bash allowlist | edit entirely; any other spawn |
| `implement` | poller only | files in its chunk | builds, tests, git inspection; no push | `AGENTS.md`, `INFO.md`, reports, continuance, directive, DECISIONS, TREE; any other spawn |
| `document-master` | gather, poller | docs (`**/*.md`), continuance, `INFO.md` | read-only bash; canon writes denied | `AGENTS.md`; source; reports; DECISIONS; TREE; directive; any other spawn |
| `poller` | nobody — leaf | nothing | `tail`, `ps`, `wc`, `pgrep`, `kill`, `sleep`, read-only `docker ps` | edit entirely; spawning; judging results |

Two details matter more than they look:

- In opencode, `edit`, `write` and `patch` all resolve against the single `edit`
  key. One `edit: deny` closes all three routes, and the engine — not the prompt —
  refuses the write.
- Every subagent has `question: deny`. A worker cannot stop and ask the operator
  a question; escalation travels up the chain as text, and only the manager
  renders it. Nobody can quietly widen their mandate by asking permission
  sideways.

Where the engine stops, the mandate takes over. `AGENTS.md` is denied to every
writer, and the shell patterns that would overwrite it require approval. The
document-master's edit surface is docs-only (`**/*.md`) and its shell is
read-only, so the mechanical routes to source are closed; the remaining
boundaries are ownership and escalation, stated as hard rules rather than
suggestions.

### One writer per artifact

| Artifact | Sole writer | Everyone else |
|---|---|---|
| `dev/reports/{unix_ts}-{title}.md` | orchestrator | implement and document-master denied; manager sees paths + digests |
| `dev/SESSIONCONTINUANCE.md` | document-master | orchestrator read **and** edit denied; implement/gather/poller denied; manager read-only |
| `dev/directive.md` | the operator | every agent read-only; no agent writes |
| `dev/DECISIONS.md` | orchestrator | document-master proposes, never writes; implement denied |
| `INFO.md` at each top-level unit root | document-master | orchestrator / implement / gather read-only, in full; **never staged** |
| `AGENTS.md` | nobody — it is canon | read-only; escalation if it is wrong |
| source tree | implement | orchestrator, gather, poller denied; doc-master docs-only |
| git commit | a fresh orchestrator, through implement | manager decides, never executes |
| `dev/TREE-*.md` | the generator, only | document-master and implement denied; no agent writes the map by hand |

Two writers to one file is how a record quietly becomes two contradictory
records. One writer with no owner turns a record into a rumour.

The report itself has a fixed six-part shape, appended in order by the
orchestrator: **Header** → **DIRECTIVE** (the brief's assumptions, one per line)
→ **GATHER** (per-assumption `CONFIRMED`/`DEVIATED` with `file:line`) →
**IMPLEMENT** (what, why, how, files, dead code purged, the exact command and
its pass/fail line) → **ORCHESTRATOR NOTES** → **LOG POINTERS** for long jobs,
plus a **HARD-WON** trailer (`NEW` findings with their proposed `INFO.md` unit
roots, and `INFO-CORRECTION` blocks with citations), or `HARD-WON: none`.
The continuance stays a terse pointer into these reports; detail lives here, not
in the session file.

The tier that did the work never commits it. An orchestrator stops at
commit-readiness — proposed message, exact paths, distilled what and why — and
returns. The manager decides. A fresh orchestrator executes the commit through an
implement child, so the committer has no attachment to the change and the
working context is never reused. After the loop-end document-master, if it
changed tracked files, the manager dispatches a fresh, file-scoped docs commit;
that is the second mandated commit path, and the tree is never left dirty.

### The gather protocol: how the system learns what is true

The gather is the only place the system discovers reality before changing it.
Its most expensive failure is not a wrong search — it is a **bounded search
whose bound was never reported**. The system has already paid for this: a gather
once reported that `provisionRecall` had zero callers. It had two live callers,
an HTTP route, a CLI command, a dashboard proxy, and two UI buttons. The grep was
correct; the conclusion was not. The caller would have built on it.

So gathering is a method, not a grep:

```mermaid
flowchart LR
  B["brief"] --> INV["1 · inventory the space<br/>before naming anything"]
  INV --> FAL["2 · declare the falsifier<br/>what would prove this false"]
  FAL --> SEARCH["search inside a space you can see"]
  SEARCH --> NEG{"writing a negative?<br/>no callers · not wired · absent"}
  NEG -->|yes| SWEEP["3 · seven-sweep<br/>exact · variants · surface names<br/>every repo · both directions<br/>dynamic dispatch · git -S"]
  NEG -->|no| CHAIN["4 · chain both terminals<br/>human trigger ↕ real effect"]
  SWEEP --> CHAIN
  CHAIN --> STATE["5 · classify<br/>WIRED · EXISTS-BUT-UNREACHABLE · ABSENT"]
  STATE --> ANCHOR["6 · re-resolve every anchor<br/>claimed vs actual"]
  ANCHOR --> SECOND["7 · second-source load-bearing claims<br/>disagreement is the finding"]
  SECOND --> LEDGER["8 · coverage ledger<br/>searched / not searched"]
  LEDGER --> DONE{{"STATUS: COMPLETE<br/>means the method ran"}}
```

**Inventory before search.** Searching for the name you were handed can only find
what the brief already knew. List the directory, enumerate the registered routes
/ commands / exports first, then search inside a space you can actually see. It
is the only way to discover the thing is called something else.

**Declare the falsifier.** Before looking, state what evidence would prove the
claim true and what would prove it false. A question you cannot falsify is one
you will accidentally confirm.

**Earn every negative.** "Has no callers", "is not wired", "does not exist" are
the highest-risk sentences a gather can write. Before any of them, the full
sweep: the exact symbol; casing and separator variants
(`provisionRecall` → `provision-recall` → `provision_recall` →
`PROVISION_RECALL`); every surface name the capability wears — CLI strings,
route literals, RPC methods, env vars, DB columns, queue names, UI handlers;
every repo in the workspace; CodeGraph in both directions; indirect invocation
through dispatch tables, registries, dynamic import, string-keyed lookup; and
`git log -S` for the commit that removed the last caller. Only after all seven
may the negative be unqualified — and the sweep must be stated. Otherwise the
only honest phrasing is "no callers *within the scope I searched*".

**Follow the capability across every boundary.** A thing is renamed at every hop:
internal function → exported symbol → HTTP route → client method → UI handler →
CLI command → doc name. Chart both terminals — up to the human trigger, down to
the real effect — and name the hop where the chain goes cold. That break is
usually the finding.

**Never collapse three different states.** `WIRED` means reachable from a real
trigger, and the trigger is named. `EXISTS-BUT-UNREACHABLE` means it exists with
no live automatic caller. `ABSENT` means it is genuinely not there, only after
the seven-sweep. "Not automatic" is not "not wired", and neither is "does not
exist".

**Re-resolve every anchor.** Line numbers rot fastest, and a symbol may move
files, not just lines. Never repeat a `file:line` from the brief, a report or a
pointer without opening the file. Report actual versus claimed whenever they
differ.

**Second-source anything load-bearing.** Corroborate with a different *kind* of
evidence: source, test, runtime output, git history, docs. When two sources
disagree, the disagreement is the finding — report both and flag it. Never
silently pick the one that fits the brief.

**Report the boundary, then run a coverage ledger.** Every finding carries what
was searched, where, and what was not searched. `STATUS: COMPLETE` means the
method ran and every brief question has evidence-backed coverage — not that the
worker ran out of ideas. An interrupted gather emits what it has and returns
`STATUS: PARTIAL — done: …; remaining: …`, and its caller resumes the same task
id rather than respawning a replacement. The 80-step cap produces a `PARTIAL`,
never a loop; exhaustion is reported, not hidden.

### Every forward pass re-validates its assumptions

A task passes through several distillations:

```
operator's words → manager's brief → orchestrator's plan → implement's chunk directive
```

Each hop is lossy. A path that was right when the manager wrote the brief may
have moved by the time an implement child opens it, and nothing in the chain
notices unless something checks on touch. So the system treats every distilled
claim as a hypothesis, never as ground truth.

The rule is mechanical: **every dispatch states the assumptions its chunk
depends on** — paths, signatures, current behavior, what a prior chunk changed —
and the delegate confirms each against the actual files *before acting*:

- `CONFIRMED` or `DEVIATED`, per assumption, with `file:line` evidence.
- A single `DEVIATED` stops the line: re-gather the drifted surface, fix the
  plan, re-dispatch. A delegate never reconciles drift silently and never widens
  scope to make the brief true.
- Only confirmed assumptions carry forward. The rest are marked **unverified**
  in the next brief instead of being quietly promoted.
- The same check applies to every later pass — follow-on gathers, fix chunks,
  documentation edits — not just the first implement.

```mermaid
sequenceDiagram
  autonumber
  participant M as manager
  participant O as orchestrator
  participant G as gather
  participant I as implement
  M->>O: brief — already a distillation
  O->>G: chart the surface + confirm these assumptions
  G-->>O: CONFIRMED / DEVIATED per assumption, file:line
  alt any DEVIATED
    O->>O: stop the line · re-gather · re-plan
  else all CONFIRMED
    O->>I: one chunk + the confirmed assumptions
    I->>I: re-check before the first edit
    I-->>O: hand-up + verbatim pass/fail
    O->>O: read the diff · write the report
  end
  O-->>M: one summary + report hand-up block
  M->>M: accept as provisional truth
```

The manager's stance is deliberately lazy: it accepts the orchestrator's summary
as **provisional truth** and does not re-verify it. The next task's gather is the
check. This keeps the expensive tier cheap and puts verification where the file
actually is. The report's GATHER section is where that verification becomes
durable: assumption by assumption, `CONFIRMED` or `DEVIATED`, with the locator.

The other half of the arrangement is that verification happens **once, by the
tier that can do it**. `implement` is the sole executor of builds, tests and
smoke; its chat hand-up must carry the exact command and the verbatim pass/fail
line. The orchestrator consumes that result and never re-runs it, and the
manager never sees the output at all — only the digest. Re-execution is wasted
tokens, not added safety. A hand-up missing its pass/fail line is incomplete and
gets resumed, not accepted.

### The map: an input that can repair itself

Planning costs one read, not a dozen `find` calls, and a planner never reads
code just to learn where things live. The map is structure only — names,
directories, counts — never contents. It is also written by two independent
paths that share one generator, because a map refreshed only by events is stale
exactly when an event is missed.

```mermaid
flowchart TD
  EV["file-change · session-idle"] --> WD["watchdog plugin<br/>debounced"]
  TICK["60s tick"] --> DIRTY{"dirty or older than 10 min?"}
  DIRTY -->|yes| SCAN["take dev/.tree.lock"]
  DIRTY -->|no| HEALTH_ONLY["rewrite health only"]
  MCP["agent calls devtree_status"] --> Q{"stale · not ok · missing?"}
  Q -->|no| HEALTH_ONLY
  Q -->|yes| REF["devtree_refresh"]
  REF --> SCAN
  WD --> SCAN
  SCAN --> GEN["one shared generator<br/>lib/tree-map.mjs"]
  GEN --> WRITE["atomic write: index + bounded slices"]
  WRITE --> HEALTH["derive health from the files"]
```

The invariants that make two writers safe:

- **One generator, two callers.** The plugin and the MCP server import the same
  `lib/tree-map.mjs`. Neither owns a copy, so they cannot drift.
- **One lock, cross-process.** Every scan takes `dev/.tree.lock`. A lock left by
  a dead PID is stolen immediately; a lock older than two minutes is treated as
  garbage even if the PID looks alive, so a crashed scan never blocks the next
  refresh.
- **Atomic writes.** Temp file plus rename, so a reader sees the old map or the
  new one, never half of either.
- **Freshness is derived from files, not process memory.** The index carries a
  `generated:` stamp; health is computed from that stamp. The watchdog's own
  liveness lives in a separate file, so "the map is stale" and "the watchdog is
  dead" stay distinguishable.
- **Five minutes is the contract.** Older than five minutes is stale by
  definition. `devtree_status` reads and never scans; `devtree_refresh` is a
  no-op on a fresh map and a full repair on a stale or unhealthy one.
- **The first scan never blocks startup.** The scaffold lands instantly and the
  map builds in the background; health reports `ok: false` until it does.
- **A broken scan says so in the map itself.** Failure writes
  `WARNING - … STOP AND ESCALATE` at the top of the index. The status reader
  treats that as not-ok, and every tier is told to escalate rather than plan.
  A stale map is repairable; a map that cannot be refreshed halts dispatch.
- **Bounded by construction.** Depth 3, 24 filenames per directory before
  `… (+N more)`, 1,200-line slices, 500-row documentation slices, recursive
  splitting before truncation. A whole map used to reach a megabyte on a real
  workspace; the planner was being told to read a file bigger than its context.

### Bootstrap is structural, not path-based

The plugin decides whether to act from a property of the project, never from a
hardcoded directory: the root is a git repository, or it carries `AGENTS.md`, or
it already has `dev/`, or one of its children is a git repository. A multi-repo
workspace qualifies through its children. Opening opencode in an arbitrary
folder does nothing.

Nothing existing is overwritten. If the plugin did not create `dev/`, it adds
only a managed ignore block for the artifacts this system owns — never a blanket
`*` that could hide real source from git. The same care applies to the map: it
describes the repository, not itself, and a real `dev/` source directory is
still shown.

### Fan-out is gated on correctness, not capacity

The orchestrator dispatches over a remote API with no shared model slot, so
parallelism is cheap. The limit is not capacity; it is collisions.

- **Parallel** only across genuinely disjoint files with no ordering dependency,
  issued in one message and consumed together.
- **Strictly sequential** whenever two chunks share a file, or one chunk's output
  is the next chunk's input. The shared contract — types, interfaces — always
  lands and is verified before its dependents fan out.
- A write collision costs far more than the wall clock a fan-out saves.

The same rule is enforced at the tool boundary: for `deepseek-*` agents the
OpenHelper plugin rewrites `background: true` to foreground on `shell` and
`subagent` (and removes the option from the schema the model sees), so a
delegate cannot return to its caller before its work does. Foreground shell
calls are capped at two minutes; on a timeout the plugin replaces the tool's
"retry with a larger timeout" tail with the loop's own instruction — start the
job detached under `dev/runs/` and watch it with a foreground poller, or, for a
leaf, report the long command to the orchestrator.

The manager may run several orchestrators, but only after the enrichment pass
has charted the project with gathers. Research with gathers, then partition
implementation precisely. "Spawn more agents" is not the strategy; disjoint
scope is.

### A long job is observable or it does not run

Anything over roughly a minute is started backgrounded, with both streams going
to a timestamped logfile under `dev/runs/<job>/`, a pidfile, and per-unit
progress lines. Watching it is offloaded to a poller with the logfile, checkpoint,
pid, planned total, hang window (about three minutes) and, where relevant, an
orphan-cleanup check. The operator can see the tail stream into the TUI and can
interrupt it.

The orchestrator takes no turns while the job and its poller run — no peeks, no
side checks. A job with no new output inside its window is treated as hung: kill
it, run the cleanup check, capture the last lines, report. A multi-minute
blocking call is forbidden, and so is a delegate tailing the log itself.

### Recovery: a delegate is never abandoned

Work is never dropped because a stream died. Every dispatch gets a unique tagged
title, and **the title is the recovery key**. Recovery is three steps:

1. the sqlite lookup — scoped to the caller's own children, with the dispatch
   title verbatim; the query matches both the bare title and the suffixed form,
   because a paraphrase returns zero rows and an unscoped prefix match can
   return a different branch of the tree;
2. a status-query resume of the same task id;
3. an id-equality check that the session resumed is the one that was dispatched.

Never respawn a replacement (that duplicates work), never resume a finished task,
and cap it at ten attempts. On the tenth failure the orchestrator stops all work
and escalates: a repeated stall is a transport or system defect, and diagnosing
it outranks the stalled task. A long job going output-silent is a different
failure with a different protocol — the poller watches the log, and no new
progress inside the hang window means kill and report.

### Findings are filtered, not harvested

Workers may volunteer a `FINDING:` — something non-obvious that cost them a wrong
turn to learn. The channel is deliberately narrow, and the orchestrator is the
filter. A finding survives only if it is **non-obvious** (no doc states it),
**earned** (something failed or surprised the worker), **evidenced** (`file:line`
or verbatim output), and **reusable** (one line the next agent can act on).

The orchestrator opens every citation it forwards. A citation that does not
support its claim is rejected outright — not repaired, not caveated — and the
child that produced it is noted. A finding that merely restates the brief, names
no dead end, or dies with the task is rejected too. Most tasks forward zero, and
that is the normal, correct outcome. An invented finding poisons the docs; a
missing one costs one rediscovery.

Survivors go to the document-master with the proposed `INFO.md` unit root(s). The
manager relays them; it does not re-judge them. A finding that never reaches the
docs was paid for twice — once to learn, once to relearn — which is why the
loop-end documentation pass is a gate, not a formality.

### Hard-won knowledge lives in `INFO.md`

A finding that survives the filter does not stay in a report. `document-master`
writes it to `INFO.md` at the **root of every top-level unit** the finding
touches — `OpenDyno/control/INFO.md` for something about `control/`, and the
same entry duplicated verbatim into `OpenDyno/grader/INFO.md` when the finding
spans both. Root-level findings go in the project-root `INFO.md`. Nothing is
written below a unit root, and `dev/` never holds an `INFO.md`. `INFO.md` is
gitignored by the plugin and never staged or committed.

Every entry is one fact: category, what, what it cost to learn, `file:line`
evidence, the one-line reuse, its mirrors, its source report, and the date it was
last verified. `INFO.md` is local devops tooling — a volatile cache, gitignored
by the plugin and never staged or committed. The reports and continuance are the
durable store. The document-master updates or prunes it on every loop-end pass:
corrections outrank new entries, stale or irrelevant entries are removed (and
every removal is recorded), and every mirror is rewritten in the same pass.

`orchestrator`, `implement` and `gather` read the `INFO.md` of every unit they
touch **in full, before anything else** — no grep, no skimming. They do not
audit it. Validation is the forward-pass check the loop already runs: an entry
that describes the surface a chunk touches becomes one of that chunk's
assumptions, confirmed or deviated with `file:line` as the work proceeds, and a
wrong or obsolete entry is handed up as an `INFO-CORRECTION` for the
document-master to apply immediately. Untouched entries stay unverified; that is
by design.

### The docs are verified against the code, not against the reports

`document-master` does not take a report's word for it. It reads its directive,
reads the named docs **in full**, derives the auxiliary docs the change implicates,
then fans out read-only gathers in waves of four to six. Each gather gets one
coherent surface and three to six falsifiable questions, with the exact doc
claims quoted. It must return a per-claim `CONFIRMED` / `DEVIATED` /
`INDETERMINATE` verdict plus `file:line`, the **means** (the command or search
space), and the falsifier: "if you cannot find X, report the space you searched."

`INDETERMINATE` is a real option; a guess is worse than nothing. Then the
document-master reconciles by edit, or archive-with-pointer, and implements
alone. Canon is always propose-only. It never deletes canon; deletion of canon is
the operator's call. `INFO.md` entries are the exception — it prunes obsolete
entries and records each removal. Its continuance edit has three tests — is it current, is it true, can it be
verified — and a strict net-neutral policy: trim first, add only a pointer, never
let the file accumulate.

### Secrets stay out of the record

Reports, logs, pointers and hand-ups never carry raw keys, tokens, DEKs,
plaintext or ciphertext — sizes only, and the rule is repeated in every tier's
file because every tier writes somewhere. `AGENTS.md` is read-only canon: if it
is wrong or stale, the loop escalates with `file:line` evidence and the operator
decides. A canon edit is never a side effect of a task.

### The operator is the last fence

Every tier has an escalation list, and they all terminate in the same place:
UX questions the canon does not answer, a tradeoff between two correct paths, a
locked-decision change, a security or blast-radius implication, a new gap, a
delegate that exhausted its resumes. The operator owns UX, architecture, locked
decisions, sprint goals, tradeoffs and commit approval — and is explicitly not
expected to read source or grep.

The manager's report is written for a non-engineer: what the problem is, how we
got here, one bullet per option with a recommendation, honest pros and cons, at
least one alternative and one failure mode. Judgment calls are labelled as
judgment calls so they can be vetoed. The manager includes the full handed-up
report paths, never a paraphrase.

### Memory is a file, not a conversation

Compaction is treated as lossy by design. On every compaction a hook injects the
on-disk pointers — the continuance, the directive, the reports, the `INFO.md`
files, both map indices, and the `devtree` pair — into the summary request. The prose can be summarized
because the pointers are not. A subagent that loses its chat is told to re-read
its brief and its in-progress report, not to reconstruct detail from memory.

`SESSIONCONTINUANCE.md` is one physical line per topic, always pointer-shaped:
`STATUS <topic> | report:<path> | commit:<state> | live:<y|n>`, with
`DRIFT <what drifted> | report:<path>` for an open fork. The format, its
validation regex and its sole validator live in
[`deepseek-document-master.md`](agents/deepseek-document-master.md). Detail never
inlines there. The reports are the durable store; the continuance is the index a
fresh context reads first.

### The checks, in one table

| Guarantee | Enforced by |
|---|---|
| The planner never changes anything | default-deny permissions; implement is the only writer of source |
| One artifact, one writer | ownership rules plus read/edit denies per tier |
| `INFO.md` never enters git | plugin-managed `.git/info/exclude` per clone |
| Verification happens once | implement is the sole executor; orchestrator consumes, never re-runs |
| No silent drift | every forward pass re-checks its assumptions; `DEVIATED` stops the line |
| No half-information | gather inventory, falsifiers, seven-sweep negatives, coverage ledger |
| No orphaned work | title-keyed recovery; resume, never respawn; ten attempts then halt |
| No invented knowledge | four-gate findings filter with citation checks; zero is normal |
| Hard-won knowledge is reused, not relearned | `INFO.md` read in full by orchestrator/implement/gather; document-master updates or prunes it each loop-end |
| Docs track the code | document-master verifies claims with its own gathers |
| A stale map cannot poison a plan | derived freshness, dual repair path, loud failure contract |
| Compaction cannot lose the thread | on-disk pointers re-injected on every compaction |
| The human keeps the decisions | escalation lists terminating at the operator |

The whole thing is six prompts, two plugins, one generator, and one MCP server —
but the behaviour comes from the constraints between them, not from any single
agent being clever.

### Weekly permission calibration

A gitignored `reports/` directory at the repository root holds calibration
reports. A scheduled job runs the `build` agent over the OpenCode session
database, extracts every `permission.rejected` event, compares it to the
friction blocks the agents self-reported, classifies each denial, and writes
`reports/{unix-timestamp}-report.md`. The calibrator reads; it never edits the
agents, plugins, or project. You read the report and decide what to change.

Install the weekly job (Sunday 03:00 local) with:

```sh
~/GitRdun/scripts/install-calibration.sh
```

The prompt is `calibration/PROMPT.md`; the runner is `scripts/calibrate.sh`. The
report is for the operator, not the loop.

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

The loop nests manager → orchestrator → implement → poller. Set
`experimental.subagent_depth` to at least `3` in `opencode.json`; the default is
`1`, and a lower value makes a leaf-spawned poller fail with a depth-limit error.

On Windows, use `--copy` (or WSL) since symlinks need elevation:

```sh
~/GitRdun/install.sh --copy
```

### Update

```sh
cd ~/GitRdun && git pull
```

With `--copy`, re-run `install.sh` afterwards.

A pull that changes a plugin needs a service restart, not just a config reload:
`opencode service restart`. The reload path can keep the previously imported
plugin module cached; the restart guarantees the new module — and the fence — is
the one running. `dev/.tree-fence.json` records the loaded version and hook count.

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
- **`dev/` grows; `INFO.md` is volatile.** Reports accumulate by design; that is
  the memory. `INFO.md` is pruned and updated by the document-master each
  loop-end, but an entry that outlives its usefulness is still a defect — prune
  it when it gets noisy.
- **It is opinionated.** The manager is deliberately crippled. If you want an
  agent that just does the work, use opencode's normal agents.
- **This is a working system, not a framework.** There is no plugin API for new
  tiers, no config schema, no test suite. It is six prompt files, two plugins,
  one shared generator and one MCP server that are known to work together.

---

## License

MIT — see [LICENSE](LICENSE).
