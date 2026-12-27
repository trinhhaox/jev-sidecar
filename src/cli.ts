#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { compactMessages, loadTranscriptFile } from "./compaction.js";
import { startDashboard } from "./dashboard.js";
import { discoverClis, discoverMcpConfig, discoverSkills } from "./discovery.js";
import { CapabilityRegistry, loadPolicyFile, normalizeCapability } from "./manifest.js";
import { startMcpServer } from "./mcp-server.js";
import { createProvider, resolveProviderInfo } from "./provider.js";
import { JevSidecarRouter } from "./router.js";
import { ReceiptStore } from "./store.js";
import type { CapabilityManifest, CompactMessage, OutcomeStatus, PlanMode, ProviderKind, StateValue } from "./types.js";
import { makeId } from "./utils.js";

const cwd = process.cwd();
const dataDirFlagIdx = process.argv.indexOf("--data-dir");
const dataDirArg = dataDirFlagIdx >= 0 ? process.argv[dataDirFlagIdx + 1] : undefined;
const sidecarRoot = resolve(dataDirArg ?? process.env.JEV_SIDECAR_DIR ?? join(cwd, ".jev-sidecar"));
const registry = new CapabilityRegistry(join(sidecarRoot, "capabilities"));
const store = new ReceiptStore(sidecarRoot);

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  try {
    if (command === "serve-mcp") return await cmdServeMcp(rest);
    if (command === "route") return await cmdRoute(rest);
    if (command === "plan") return await cmdPlan(rest);
    if (command === "compact") return await cmdCompact(rest);
    if (command === "discover") return await cmdDiscover(rest);
    if (command === "report-outcome") return await cmdReportOutcome(rest);
    if (command === "dashboard") return await cmdDashboard(rest);
    if (command === "config") return await cmdConfig(rest);
    if (command === "doctor") return await cmdDoctor(rest);
    printHelp();
  } catch (error) {
    console.error(`jev-sidecar: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

async function cmdServeMcp(args: string[]): Promise<void> {
  const policy = await loadPolicyFile(opt(args, "--policy") ?? join(sidecarRoot, "policy.json"));
  const provider = createProvider({
    provider: opt(args, "--provider") as ProviderKind | undefined,
    model: opt(args, "--model"),
  });
  await startMcpServer({ registry, store, policy, provider });
}

async function cmdRoute(args: string[]): Promise<void> {
  const request = opt(args, "--request");
  if (!request) throw new Error("--request is required");
  const candidates = await loadCandidates(args);
  const policy = await loadPolicyFile(opt(args, "--policy") ?? join(sidecarRoot, "policy.json"));
  const provider = createProvider({
    provider: opt(args, "--provider") as ProviderKind | undefined,
    model: opt(args, "--model"),
  });
  const contextStr = opt(args, "--context");
  const inputStr = opt(args, "--input");
  const result = await new JevSidecarRouter(provider, policy).route(
    {
      request,
      context: contextStr ? (JSON.parse(contextStr) as Record<string, unknown>) : undefined,
      input: inputStr ? JSON.parse(inputStr) : undefined,
      actor_permissions: opt(args, "--actor-permissions")?.split(",").filter(Boolean),
    },
    candidates,
  );
  const saved_to = await store.saveDecision(result);
  console.log(JSON.stringify({ ...result, saved_to }, null, 2));
  process.exitCode = result.error ? 1 : result.status === "selected" ? 0 : 2;
}

async function cmdPlan(args: string[]): Promise<void> {
  const request = opt(args, "--request");
  if (!request) throw new Error("--request is required");
  const candidates = await loadCandidates(args);
  const policy = await loadPolicyFile(opt(args, "--policy") ?? join(sidecarRoot, "policy.json"));
  const provider = createProvider({
    provider: opt(args, "--provider") as ProviderKind | undefined,
    model: opt(args, "--model"),
  });
  const stepsOpt = opt(args, "--steps");
  const result = await new JevSidecarRouter(provider, policy).plan(
    { request },
    candidates,
    {
      steps: stepsOpt ? Number(stepsOpt) : 3,
      mode: (opt(args, "--mode") as PlanMode | undefined) ?? "serial",
      sequence: (opt(args, "--sequence") as "argmax" | "beam" | undefined) ?? undefined,
      group_by: (opt(args, "--group-by") as "server" | "type" | undefined) ?? undefined,
      thread_context: args.includes("--thread-context"),
    },
  );
  const saved_to = await store.savePlan(result);
  console.log(JSON.stringify({ ...result, saved_to }, null, 2));
}

async function cmdCompact(args: string[]): Promise<void> {
  const transcriptPath = opt(args, "--transcript");
  if (!transcriptPath) throw new Error("usage: jev-sidecar compact --transcript <path.json|jsonl>");
  const messages: CompactMessage[] = await loadTranscriptFile(transcriptPath);
  const provider = createProvider({
    provider: opt(args, "--provider") as ProviderKind | undefined,
    model: opt(args, "--model"),
  });
  const result = await compactMessages(messages, provider, {
    goal: opt(args, "--goal"),
    keepThreshold: opt(args, "--threshold") ? Number(opt(args, "--threshold")) : undefined,
    preserveRecentMessages: opt(args, "--preserve") ? Number(opt(args, "--preserve")) : undefined,
  });
  const saved_to = await store.saveCompaction(result);
  console.log(JSON.stringify({ ...result, saved_to }, null, 2));
}

async function cmdDiscover(args: string[]): Promise<void> {
  const skillsDir = opt(args, "--skills");
  const mcpConfig = opt(args, "--mcp");
  const clis = opt(args, "--cli");
  if (!skillsDir && !mcpConfig && !clis) {
    throw new Error("usage: jev-sidecar discover [--skills <dir>] [--mcp <mcp.json>] [--cli git,docker]");
  }
  const found: CapabilityManifest[] = [];
  if (skillsDir) found.push(...(await discoverSkills(skillsDir)));
  if (mcpConfig) found.push(...(await discoverMcpConfig(mcpConfig)));
  if (clis) found.push(...(await discoverClis(clis.split(","))));
  const written = await registry.saveMany(found, args.includes("--overwrite"));
  console.log(JSON.stringify({ discovered: found.length, written: written.length, ids: found.map((c) => c.id) }, null, 2));
}

async function cmdReportOutcome(args: string[]): Promise<void> {
  const targetId = opt(args, "--id");
  const status = opt(args, "--status") as OutcomeStatus | undefined;
  if (!targetId || !status) {
    throw new Error("usage: jev-sidecar report-outcome --id <decision_id> --status succeeded|failed|re_ran");
  }
  const saved = await store.saveOutcome({
    outcome_id: makeId("out"),
    target_id: targetId,
    target_kind: (opt(args, "--kind") as "decision" | "plan" | "compaction" | undefined) ?? "decision",
    status,
    selected_capability: opt(args, "--capability"),
    notes: opt(args, "--notes"),
    recorded_at: new Date().toISOString(),
  });
  console.log(JSON.stringify({ ok: true, saved_to: saved }, null, 2));
}

async function cmdDashboard(args: string[]): Promise<void> {
  const port = Number(opt(args, "--port") ?? 8789);
  const server = await startDashboard(sidecarRoot, port);
  console.log(`Jev Sidecar Dashboard: http://127.0.0.1:${port}`);
  await new Promise<void>((res) => server.once("close", res));
}

async function cmdConfig(args: string[]): Promise<void> {
  const binPath = resolve(fileURLToPath(new URL("../bin/jev-sidecar.mjs", import.meta.url)));
  const provider = (opt(args, "--provider") as ProviderKind | undefined) ?? "auto";
  const serverEntry = {
    command: process.execPath,
    args: [binPath, "serve-mcp", "--provider", provider],
    env: {
      TYPESAFE_API_KEY: "${TYPESAFE_API_KEY}",
      OPENROUTER_API_KEY: "${OPENROUTER_API_KEY}",
    },
  };
  console.log(
    JSON.stringify(
      {
        antigravity_mcp_config_snippet: { mcpServers: { "jev-sidecar": serverEntry } },
        claude_code_mcp_json_snippet: { mcpServers: { "jev-sidecar": serverEntry } },
      },
      null,
      2,
    ),
  );
}

async function cmdDoctor(args: string[]): Promise<void> {
  const providerArg = (opt(args, "--provider") as ProviderKind | undefined) ?? "auto";
  const info = resolveProviderInfo(providerArg);
  const registered = await registry.list();
  const report: Record<string, unknown> = {
    node: process.version,
    resolved_provider: info.provider,
    key_env: info.keyEnv,
    key_present: info.keyEnv ? Boolean(process.env[info.keyEnv]?.trim()) : false,
    registered_capabilities: registered.length,
    sidecar_dir: sidecarRoot,
  };
  if (args.includes("--live")) {
    const provider = createProvider({ provider: providerArg });
    const raw = await provider.decide({
      state: "Connection check: status is READY" as StateValue,
      questions: {
        ready: {
          type: "noul",
          instructions: "Is the status READY?",
          criteria: { true: "Status is READY", false: "Status is NOT READY" },
        },
      },
    });
    report.live_probe = { provider: provider.name, answers: raw.answers };
  }
  console.log(JSON.stringify(report, null, 2));
}

async function loadCandidates(args: string[]): Promise<CapabilityManifest[]> {
  const inline = opt(args, "--candidates");
  const file = opt(args, "--candidates-file");
  if (!inline && !file) return registry.list();
  const raw = parse(file ? await readFile(resolve(file), "utf8") : inline!);
  const list = Array.isArray(raw) ? raw : (raw as { candidates?: unknown[] })?.candidates;
  if (!Array.isArray(list)) throw new Error("candidates must be an array or { candidates: [...] }");
  return list.map((c, i) => normalizeCapability(c, `candidates[${i}]`, (m) => console.error(m)));
}

function opt(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx < 0) return undefined;
  const val = args[idx + 1];
  if (val === undefined || val.startsWith("--")) throw new Error(`${flag} requires a value`);
  return val;
}

function printHelp(): void {
  console.log(`jev-sidecar — Unified Jev System-One MCP Sidecar for Antigravity & Claude Code

Commands:
  serve-mcp [--provider auto|typesafe|openrouter|demo] [--model <name>]
  route --request "..." [--candidates JSON | --candidates-file FILE] [--provider ...]
  plan --request "..." [--steps 3] [--mode serial|batch|decompose] [--sequence beam]
  compact --transcript <path.json|jsonl> [--goal "..."] [--threshold 0.5]
  discover [--skills <dir>] [--mcp <mcp.json>] [--cli git,docker] [--overwrite]
  report-outcome --id <target_id> --status succeeded|failed|re_ran [--notes "..."]
  dashboard [--port 8789]
  config [--provider auto|typesafe|openrouter|demo]
  doctor [--provider auto|typesafe|openrouter|demo] [--live]
`);
}

void main();
