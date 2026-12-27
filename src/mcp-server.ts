import { createInterface } from "node:readline";
import { compactMessages, loadTranscriptFile } from "./compaction.js";
import { discoverClis, discoverMcpConfig, discoverSkills } from "./discovery.js";
import { CapabilityRegistry, normalizeCapability } from "./manifest.js";
import { JevSidecarRouter } from "./router.js";
import { ReceiptStore } from "./store.js";
import type {
  CompactMessage,
  JevProvider,
  JevQuestion,
  OutcomeRecord,
  OutcomeStatus,
  PlanMode,
  RouteInput,
  RouterPolicy,
  StateValue,
} from "./types.js";
import { isRecord, makeId } from "./utils.js";

export interface McpServerOptions {
  registry: CapabilityRegistry;
  store: ReceiptStore;
  policy: RouterPolicy;
  provider: JevProvider;
}

export interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

const SERVER_INSTRUCTIONS =
  "Jev Sidecar provides System-One typed decisions for Antigravity and Claude Code: " +
  "(1) Call jev_route or jev_plan before choosing among many skills, MCP tools, models, or subagents; " +
  "(2) Call jev_evaluate to combine Choice/Score/Noul checks (e.g. guardrail + risk + tool choice) in one round-trip; " +
  "(3) Call jev_compact to prune stale tool outputs verbatim without lossy summarization; " +
  "(4) Call jev_report_outcome after execution to record real outcomes. " +
  "Jev Sidecar is decision-only and never executes external tools implicitly.";

export async function startMcpServer(options: McpServerOptions): Promise<void> {
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") throw error;
  });
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch {
      writeJsonRpc({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      continue;
    }
    const response = await handleMcpMessage(message, options);
    if (response) writeJsonRpc(response);
  }
}

export async function handleMcpMessage(
  message: JsonRpcMessage,
  options: McpServerOptions,
): Promise<JsonRpcResponse | null> {
  if (message.method === "notifications/initialized" || message.method === "notifications/cancelled") {
    return null;
  }
  try {
    if (message.method === "initialize") {
      const params = isRecord(message.params) ? message.params : {};
      const clientVersion = typeof params.protocolVersion === "string" ? params.protocolVersion : "2024-11-05";
      const negotiated = /^\d{4}-\d{2}-\d{2}$/.test(clientVersion) ? clientVersion : "2024-11-05";
      return ok(message.id, {
        protocolVersion: negotiated,
        capabilities: { tools: {} },
        serverInfo: { name: "jev-sidecar", version: "0.1.0" },
        instructions: SERVER_INSTRUCTIONS,
      });
    }
    if (message.method === "ping") return ok(message.id, {});
    if (message.method === "tools/list") return ok(message.id, { tools: toolDefinitions() });
    if (message.method === "tools/call") return await handleToolCall(message, options);
    return {
      jsonrpc: "2.0",
      id: message.id ?? null,
      error: { code: -32601, message: `Method not found: ${message.method}` },
    };
  } catch (error) {
    return {
      jsonrpc: "2.0",
      id: message.id ?? null,
      error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
    };
  }
}

async function handleToolCall(message: JsonRpcMessage, options: McpServerOptions): Promise<JsonRpcResponse> {
  const params = isRecord(message.params) ? message.params : {};
  const name = typeof params.name === "string" ? params.name : "";
  const args = isRecord(params.arguments) ? params.arguments : {};

  if (name === "jev_capabilities") {
    const discovered = [];
    if (typeof args.discover_skills_dir === "string") {
      discovered.push(...(await discoverSkills(args.discover_skills_dir)));
    }
    if (typeof args.discover_mcp_config === "string") {
      discovered.push(...(await discoverMcpConfig(args.discover_mcp_config)));
    }
    if (Array.isArray(args.discover_clis)) {
      discovered.push(...(await discoverClis(args.discover_clis.map(String))));
    }
    if (discovered.length > 0 && args.save === true) {
      await options.registry.saveMany(discovered);
    }
    const registered = await options.registry.list();
    return toolResult(message.id, {
      provider: options.provider.name,
      registered_count: registered.length,
      discovered_count: discovered.length,
      capabilities: discovered.length > 0 ? discovered : registered,
    });
  }

  if (name === "jev_route") {
    if (typeof args.request !== "string" || !args.request.trim()) {
      return invalidParams(message.id, "jev_route requires a non-empty string 'request'");
    }
    const routeInput: RouteInput = {
      request: args.request,
      context: isRecord(args.context) ? args.context : undefined,
      actor: typeof args.actor === "string" ? args.actor : undefined,
      actor_permissions: Array.isArray(args.actor_permissions) ? args.actor_permissions.map(String) : undefined,
      input: args.input,
    };
    const candidates = await resolveCandidates(args.candidates, options.registry);
    const decision = await new JevSidecarRouter(options.provider, options.policy).route(routeInput, candidates);
    const saved_to = await options.store.saveDecision(decision);
    return toolResult(message.id, { ...decision, saved_to });
  }

  if (name === "jev_plan") {
    if (typeof args.request !== "string" || !args.request.trim()) {
      return invalidParams(message.id, "jev_plan requires a non-empty string 'request'");
    }
    const routeInput: RouteInput = {
      request: args.request,
      context: isRecord(args.context) ? args.context : undefined,
      actor: typeof args.actor === "string" ? args.actor : undefined,
      actor_permissions: Array.isArray(args.actor_permissions) ? args.actor_permissions.map(String) : undefined,
    };
    const candidates = await resolveCandidates(args.candidates, options.registry);
    const plan = await new JevSidecarRouter(options.provider, options.policy).plan(routeInput, candidates, {
      steps: typeof args.steps === "number" ? args.steps : undefined,
      mode: typeof args.mode === "string" ? (args.mode as PlanMode) : undefined,
      sequence: args.sequence === "beam" || args.sequence === "argmax" ? args.sequence : undefined,
      diversity_penalty: typeof args.diversity_penalty === "number" ? args.diversity_penalty : undefined,
      group_by: args.group_by === "server" || args.group_by === "type" ? args.group_by : undefined,
      thread_context: typeof args.thread_context === "boolean" ? args.thread_context : undefined,
      state_detail: args.state_detail === "targets" || args.state_detail === "names" ? args.state_detail : undefined,
    });
    const saved_to = await options.store.savePlan(plan);
    return toolResult(message.id, { ...plan, saved_to });
  }

  if (name === "jev_evaluate") {
    if (args.state === undefined || !isRecord(args.questions)) {
      return invalidParams(message.id, "jev_evaluate requires 'state' and a 'questions' object");
    }
    const candidates = Array.isArray(args.candidates)
      ? args.candidates.map((c, i) => normalizeCapability(c, `candidates[${i}]`))
      : undefined;
    const raw = await options.provider.decide({
      state: args.state as StateValue,
      questions: args.questions as Record<string, JevQuestion>,
      candidates,
      model: typeof args.model === "string" ? args.model : undefined,
    });
    return toolResult(message.id, {
      provider: options.provider.name,
      model: raw.model ?? options.provider.model ?? null,
      answers: raw.answers ?? {},
      usage: raw.usage ?? null,
    });
  }

  if (name === "jev_compact") {
    let messages: CompactMessage[];
    if (typeof args.transcript_path === "string" && args.transcript_path.trim()) {
      messages = await loadTranscriptFile(args.transcript_path);
    } else if (Array.isArray(args.messages)) {
      messages = args.messages as CompactMessage[];
    } else {
      return invalidParams(message.id, "jev_compact requires either 'messages' array or 'transcript_path'");
    }
    const result = await compactMessages(messages, options.provider, {
      goal: typeof args.goal === "string" ? args.goal : undefined,
      keepThreshold: typeof args.keep_threshold === "number" ? args.keep_threshold : undefined,
      preserveRecentMessages:
        typeof args.preserve_recent_messages === "number" ? args.preserve_recent_messages : undefined,
      truncateHeadChars: typeof args.truncate_head_chars === "number" ? args.truncate_head_chars : undefined,
      previewChars: typeof args.preview_chars === "number" ? args.preview_chars : undefined,
    });
    const saved_to = await options.store.saveCompaction(result);
    return toolResult(message.id, {
      ...result,
      saved_to,
      ...(args.include_messages === false ? { messages: undefined } : {}),
    });
  }

  if (name === "jev_report_outcome") {
    if (typeof args.target_id !== "string" || !args.target_id.trim()) {
      return invalidParams(message.id, "jev_report_outcome requires 'target_id'");
    }
    const status = args.status as OutcomeStatus;
    if (!["started", "succeeded", "failed", "re_ran", "cancelled"].includes(status)) {
      return invalidParams(message.id, "status must be started, succeeded, failed, re_ran, or cancelled");
    }
    const targetKind =
      args.target_kind === "plan" || args.target_kind === "compaction" ? args.target_kind : "decision";
    const record: OutcomeRecord = {
      outcome_id: makeId("out"),
      target_id: args.target_id.trim(),
      target_kind: targetKind,
      status,
      selected_capability: typeof args.selected_capability === "string" ? args.selected_capability : undefined,
      notes: typeof args.notes === "string" ? args.notes : undefined,
      recorded_at: new Date().toISOString(),
    };
    const saved_to = await options.store.saveOutcome(record);
    return toolResult(message.id, { ...record, saved_to });
  }

  return invalidParams(message.id, `Unknown tool: ${name}`);
}

async function resolveCandidates(raw: unknown, registry: CapabilityRegistry) {
  if (raw === undefined) return registry.list();
  if (!Array.isArray(raw)) throw new Error("candidates must be an array");
  return raw.map((c, i) => normalizeCapability(c, `candidates[${i}]`, (m) => console.error(m)));
}

function toolDefinitions() {
  return [
    {
      name: "jev_route",
      description:
        "Route a task to the best single capability (skill, MCP tool, CLI, model, or subagent) using Jev Choice + local fail-closed policy. Supports 2-stage Top-K for large catalogs. Decision-only.",
      inputSchema: {
        type: "object",
        properties: {
          request: { type: "string", description: "Task or intent to route (English preferred for highest accuracy)" },
          context: { type: "object", description: "Optional structured JSON state" },
          actor: { type: "string" },
          actor_permissions: { type: "array", items: { type: "string" } },
          input: { description: "Optional arguments to validate against selected capability's input_schema" },
          candidates: { type: "array", items: { type: "object" }, description: "Inline candidates; omits to use local registry" },
        },
        required: ["request"],
      },
    },
    {
      name: "jev_plan",
      description:
        "Plan an ordered multi-step capability sequence (serial, batch with policy-filtered beam search, or decompose).",
      inputSchema: {
        type: "object",
        properties: {
          request: { type: "string" },
          context: { type: "object" },
          actor: { type: "string" },
          actor_permissions: { type: "array", items: { type: "string" } },
          candidates: { type: "array", items: { type: "object" } },
          steps: { type: "integer", minimum: 1, maximum: 10 },
          mode: { type: "string", enum: ["serial", "batch", "decompose"] },
          sequence: { type: "string", enum: ["argmax", "beam"] },
          diversity_penalty: { type: "number", minimum: 0 },
          group_by: { type: "string", enum: ["server", "type"] },
          thread_context: { type: "boolean" },
          state_detail: { type: "string", enum: ["names", "targets"] },
        },
        required: ["request"],
      },
    },
    {
      name: "jev_evaluate",
      description:
        "Evaluate a mixed batch of Choice, Score, and Noul questions against one structured state in a single Jev round-trip (supports speculative fan-out and guardrails).",
      inputSchema: {
        type: "object",
        properties: {
          state: { description: "String, JSON object, or array of text values" },
          questions: { type: "object", description: "Map of questionKey -> { type: 'choice'|'score'|'noul', instructions, criteria }" },
          candidates: { type: "array", items: { type: "object" } },
          model: { type: "string" },
        },
        required: ["state", "questions"],
      },
    },
    {
      name: "jev_compact",
      description:
        "Verbatim context compaction using Jev Noul decisions: keeps 100% of user/assistant text intact and prunes/truncates only stale tool calls & results. Accepts inline messages or a transcript_path (JSON/JSONL).",
      inputSchema: {
        type: "object",
        properties: {
          messages: { type: "array", items: { type: "object" } },
          transcript_path: { type: "string", description: "Path to Antigravity transcript.jsonl or Claude Code session JSONL" },
          goal: { type: "string" },
          keep_threshold: { type: "number" },
          preserve_recent_messages: { type: "integer" },
          truncate_head_chars: { type: "integer" },
          preview_chars: { type: "integer" },
          include_messages: { type: "boolean", description: "Set false to return only stats and decisions" },
        },
      },
    },
    {
      name: "jev_capabilities",
      description: "List registered capabilities or discover local Skills, MCP servers, and CLIs.",
      inputSchema: {
        type: "object",
        properties: {
          discover_skills_dir: { type: "string" },
          discover_mcp_config: { type: "string" },
          discover_clis: { type: "array", items: { type: "string" } },
          save: { type: "boolean", description: "Persist discovered manifests into .jev-sidecar/capabilities" },
        },
      },
    },
    {
      name: "jev_report_outcome",
      description: "Report actual execution outcome (succeeded/failed/re_ran) for a decision, plan, or compaction receipt.",
      inputSchema: {
        type: "object",
        properties: {
          target_id: { type: "string" },
          target_kind: { type: "string", enum: ["decision", "plan", "compaction"] },
          status: { type: "string", enum: ["started", "succeeded", "failed", "re_ran", "cancelled"] },
          selected_capability: { type: "string" },
          notes: { type: "string" },
        },
        required: ["target_id", "status"],
      },
    },
  ];
}

function toolResult(id: string | number | null | undefined, value: unknown): JsonRpcResponse {
  return ok(id, {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    structuredContent: value,
    isError: false,
  });
}

function ok(id: string | number | null | undefined, value: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id: id ?? null, result: value };
}

function invalidParams(id: string | number | null | undefined, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id: id ?? null, error: { code: -32602, message } };
}

function writeJsonRpc(message: JsonRpcResponse): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}
