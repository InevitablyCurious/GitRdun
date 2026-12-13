import { Plugin } from "@opencode/plugin"

/**
 * Durable-state anchor: keeps the on-disk pointers alive across compaction.
 *
 * On every compaction (auto or manual), inject a durable-state anchor into the
 * compaction request so the post-compaction summary ALWAYS points the agent
 * back to the on-disk sources of truth (which survive compaction). This is the
 * self-enforcing half of the "durable state lives in SESSIONCONTINUANCE.md"
 * rule — the agent can lose chat nuance to a compact, but never the pointer to
 * where the real state lives.
 *
 * V2 port (2026-10-06): V1 `experimental.session.compacting` (push onto
 * output.context) → `ctx.session.hook("compaction", ...)` (push a SystemPart
 * onto event.system). The dedicated `compaction` hook fires for every
 * compaction model request; the anchor is appended, never replacing the
 * request's own system prompt.
 */
export default Plugin.define({
  id: "orchestrator.compaction",
  async setup(ctx) {
    await ctx.session.hook("compaction", (event) => {
      event.system.push({
        type: "text",
        text: [
          "## DURABLE STATE — RE-READ THESE AFTER COMPACTION (they live on disk, not in chat):",
          "- dev/SESSIONCONTINUANCE.md — THE source of truth for where we are: current situation, what's done (with commit hashes), the next step, and open gaps. Read it before acting.",
          "- dev/directive.md — operator-owned instruction/scratch file; every tier may read it; no agent writes it.",
          "- AGENTS.md at the project root — always-applied directives for THIS repository: the manager→orchestrator→{gather,implement} delegation hierarchy, the document-master, and the context-management rules. If this repository has none, say so once and proceed.",
          "- dev/reports/ — verbatim what/why/how + dead-code-purged records from this session's implement/orchestrator runs.",
          "- INFO.md at the project root and at each top-level unit root — verified hard-won knowledge. Read the relevant INFO.md in full before acting in that unit; it is volatile prior knowledge, not canon, and the code wins on a conflict. Do not audit it: validate entries you cross and surface an INFO-CORRECTION.",
          "- dev/TREE-FILE.md + dev/TREE-MD.md — structure and documentation indices; each is an index of slices, so read the index then only the slices you need.",
          "- devtree_status / devtree_refresh — the MCP pair that reports and repairs map freshness. Call devtree_status before trusting the maps; call devtree_refresh if it reports stale (older than 5 minutes) or not ok. Never read or edit dev/.tree-health.json by hand.",
          "- IF YOU ARE A SUBAGENT MID-TASK (orchestrator/implement): your high-value state lives on disk, NOT in this chat — re-read your TASK BRIEF and the in-progress report under dev/reports/ before continuing.",
          "These paths are relative to the project root opencode was launched in. Do NOT reconstruct lost detail from memory — re-read the file. Preserve across this compaction: the ACTIVE task, key decisions, files in flight, commit hashes, and any pending escalation to the operator.",
        ].join("\n"),
      })
    })
  },
})
