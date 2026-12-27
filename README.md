# Jev Sidecar (MCP Server + Skill for Antigravity & Claude Code)

Unified System-One decision sidecar combining the core patterns of **JevRouter**, **fast-jev-compaction**, and **jev-ultrafast** into one lightweight TypeScript MCP server + CLI + Skills.

## What is included

- **6 MCP Tools (`serve-mcp`):**
  1. `jev_route` — Single-step & 2-stage Top-K routing with fail-closed policy (availability, permissions, risk, verification, confirmation, JSON input validation).
  2. `jev_plan` — Multi-step planning (`serial`, `batch` with **policy-filtered beam search**, `decompose` supporting EN/VI/ZH markers, `group_by`).
  3. `jev_evaluate` — Mixed `Choice` + `Score` + `Noul` batch in 1 round-trip (supports speculative fan-out and guardrails).
  4. `jev_compact` — Verbatim context compaction (7-stage `fitState` with Unicode/Vietnamese token estimation, head previews for tool results, bounded concurrency, and native support for Antigravity/Claude Code JSONL transcripts).
  5. `jev_capabilities` — Read-only discovery for Skills (`SKILL.md`), CLIs (`--help`), and stdio MCP servers (multi-protocol version negotiation).
  6. `jev_report_outcome` — Closes the execution feedback loop (`succeeded` / `failed` / `re_ran`) into local receipts and dashboard.
- **Provider auto-detection:** `TYPESAFE_API_KEY` / `JEV_API_KEY` → `OPENROUTER_API_KEY` → `demo` offline (zero-config local testing).
- **Skills:**
  - Antigravity: `../.agents/skills/jev-sidecar/SKILL.md`
  - Claude Code: `./skills/jev-sidecar/SKILL.md` (copy to `~/.claude/skills/jev-sidecar/SKILL.md` or `.claude/skills/jev-sidecar/SKILL.md`)

## Setup

```bash
cd /Users/trinhhao/Antigravity/jev-sidecar
npm install
npm run build
npm run test:src
```

### Connect to Antigravity / Claude Code MCP

Run `node bin/jev-sidecar.mjs config` or copy `mcp.example.json` into:
- **Antigravity:** `~/.gemini/config/mcp_config.json` (or workspace `.agents/mcp_config.json`)
- **Claude Code:** `.mcp.json` in project root (or `~/.claude.json`)

### Local Dashboard

```bash
node bin/jev-sidecar.mjs dashboard --port 8789
```
