---
name: jev-sidecar
description: Use Jev Sidecar (MCP or CLI) in Claude Code for fast System-One routing across tools/skills/subagents (jev_route, jev_plan), single-round-trip Choice/Score/Noul checks (jev_evaluate), verbatim session compaction (jev_compact), and execution outcome tracking (jev_report_outcome).
---

# Jev Sidecar (Claude Code Skill)

Invoke `/jev-sidecar` when you want fast typed decisions or verbatim context compaction powered by TypeSafe Jev (or OpenRouter Decisions).

## Quick Workflow

1. **Discover local capabilities (optional, one-time):**
   Call `jev_capabilities` with `discover_skills_dir` / `discover_mcp_config` and `save: true`.
2. **Route a non-trivial step:**
   Call `jev_route` with a concise English `request`, structured `context`, and relevant `candidates` (or omit `candidates` to use `.jev-sidecar/capabilities`).
3. **Plan multi-step work:**
   Call `jev_plan` with `mode: "batch"`, `sequence: "beam"` (for ≤ 32 candidates) or `mode: "serial"` (for larger catalogs).
4. **Mixed guardrails in 1 call:**
   Call `jev_evaluate` combining `noul` (should a tool run?), `score` (risk/urgency), and `choice` (which capability?).
5. **Verbatim compaction:**
   Call `jev_compact` with `transcript_path` (Claude Code session JSONL) or `messages[]` to prune stale tool calls/results while preserving 100% of user and assistant text.
6. **Close the feedback loop:**
   After executing the host-approved step, call `jev_report_outcome` with `target_id` and `status` (`succeeded` | `failed` | `re_ran`).

## CLI Fallback

```bash
node /Users/trinhhao/Antigravity/jev-sidecar/bin/jev-sidecar.mjs doctor
node /Users/trinhhao/Antigravity/jev-sidecar/bin/jev-sidecar.mjs config
```

## Safety

- Never execute filtered or unresolved capabilities.
- Respect `needs_confirmation` and `no_decision`.
- Keep `TYPESAFE_API_KEY` or `OPENROUTER_API_KEY` in environment variables; never paste keys into prompts or files.
