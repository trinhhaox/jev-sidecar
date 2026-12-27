import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { compactMessages, loadTranscriptFile } from "../src/compaction.js";
import { CapabilityRegistry, normalizeCapability } from "../src/manifest.js";
import { handleMcpMessage } from "../src/mcp-server.js";
import { DemoJevProvider, resolveProviderInfo, validateEndpoint } from "../src/provider.js";
import { JevSidecarRouter, ruleDecompose } from "../src/router.js";
import { ReceiptStore } from "../src/store.js";
import type { CapabilityManifest, CompactMessage, JevProvider, JevRawResponse, JevRequestPayload } from "../src/types.js";
import { estimateTokens } from "../src/utils.js";

class StubProvider implements JevProvider {
  readonly name = "stub";
  calls = 0;
  constructor(private readonly handler: (req: JevRequestPayload) => JevRawResponse) {}
  async decide(req: JevRequestPayload): Promise<JevRawResponse> {
    this.calls += 1;
    return this.handler(req);
  }
}

describe("Jev Sidecar Core", () => {
  it("validates endpoint security (HTTPS or loopback only)", () => {
    assert.equal(validateEndpoint("https://api.typesafe.ai/v1/systemone"), "https://api.typesafe.ai/v1/systemone");
    assert.equal(validateEndpoint("http://127.0.0.1:8787/v1"), "http://127.0.0.1:8787/v1");
    assert.throws(() => validateEndpoint("http://example.com/v1"), /Insecure Jev endpoint/);
  });

  it("auto-detects provider priority: typesafe -> openrouter -> demo", () => {
    assert.equal(resolveProviderInfo("auto", { TYPESAFE_API_KEY: "k1", OPENROUTER_API_KEY: "k2" }).provider, "typesafe");
    assert.equal(resolveProviderInfo("auto", { OPENROUTER_API_KEY: "k2" }).provider, "openrouter");
    assert.equal(resolveProviderInfo("auto", {}).provider, "demo");
  });

  it("estimates Vietnamese and CJK tokens without over-penalizing diacritics as symbols", () => {
    const en = estimateTokens("Fix the failing authentication test in src/auth.ts");
    const vi = estimateTokens("Sửa lỗi kiểm thử xác thực trong tệp src/auth.ts");
    assert.ok(en > 5 && en < 30);
    assert.ok(vi > 5 && vi < 35);
  });

  it("decomposes Vietnamese multi-step instructions cleanly", () => {
    const goals = ruleDecompose("Đầu tiên tìm file cấu hình. Sau đó sửa lỗi cổng kết nối. Cuối cùng chạy unit test.");
    assert.equal(goals.length, 3);
  });

  it("policy-filtered beam search ignores filtered candidates before selecting sequence", async () => {
    const candidates: CapabilityManifest[] = [
      { id: "danger_tool", name: "Danger", type: "cli", description: "Dangerous", risk: { level: "critical" } },
      { id: "safe_a", name: "Safe A", type: "skill", description: "Search code", risk: { level: "low" } },
      { id: "safe_b", name: "Safe B", type: "skill", description: "Run tests", risk: { level: "low" } },
    ];
    const stub = new StubProvider(() => ({
      answers: {
        step1: { type: "choice", choice: "danger_tool", probabilities: { danger_tool: 0.7, safe_a: 0.2, safe_b: 0.1 }, confidence: 0.9 },
        step2: { type: "choice", choice: "safe_a", probabilities: { danger_tool: 0.05, safe_a: 0.5, safe_b: 0.45 }, confidence: 0.9 },
      },
    }));
    const router = new JevSidecarRouter(stub, { allowed_risk_levels: ["low", "medium"], min_confidence: 0.5 });
    const plan = await router.plan({ request: "Search then test" }, candidates, {
      mode: "batch",
      steps: 2,
      sequence: "beam",
      diversity_penalty: 1.0,
    });
    assert.equal(plan.steps[0]?.decision.selected, "safe_a");
    assert.equal(plan.steps[1]?.decision.selected, "safe_b");
  });

  it("reports fallback capability id when input_schema validation fails", async () => {
    const candidates: CapabilityManifest[] = [
      { id: "blocked", name: "Blocked", type: "cli", description: "Blocked", risk: { level: "critical" } },
      {
        id: "safe_strict",
        name: "Safe Strict",
        type: "skill",
        description: "Requires query string",
        risk: { level: "low" },
        input_schema: { type: "object", required: ["query"], properties: { query: { type: "string" } } },
      },
    ];
    const stub = new StubProvider(() => ({
      answers: {
        tool: { type: "choice", choice: "blocked", probabilities: { blocked: 0.8, safe_strict: 0.2 }, confidence: 0.9 },
      },
    }));
    const router = new JevSidecarRouter(stub, { allowed_risk_levels: ["low"], min_confidence: 0.5 });
    const result = await router.route({ request: "run", input: {} }, candidates);
    assert.equal(result.status, "no_decision");
    assert.match(result.fallback.reason ?? "", /safe_strict/);
  });

  it("compacts tool calls verbatim while preserving all user/assistant text and result previews", async () => {
    let seenState: unknown;
    const stub = new StubProvider((req) => {
      seenState = req.state;
      return {
        answers: {
          call_t1: { type: "noul", noul: 0.2 },
          result_t1: { type: "noul", noul: 0.1 },
          call_t2: { type: "noul", noul: 0.85 },
          result_t2: { type: "noul", noul: 0.2 },
        },
      };
    });

    const messages: CompactMessage[] = [
      { role: "user", text: "Fix auth bug. Never touch generated files.", toolUses: [] },
      { role: "assistant", text: "Checking logs", toolUses: [{ tool_use_id: "u1", tool: "Read", input: { path: "old.log" } }] },
      { role: "user", text: "", toolUses: [], toolResults: [{ tool_use_id: "u1", text: "A".repeat(2000) }] },
      { role: "assistant", text: "Inspecting auth", toolUses: [{ tool_use_id: "u2", tool: "Read", input: { path: "src/auth.ts" } }] },
      { role: "user", text: "", toolUses: [], toolResults: [{ tool_use_id: "u2", text: "export function login() { " + "B".repeat(1500) + " }" }] },
      { role: "assistant", text: "Found the issue, patching now.", toolUses: [] },
    ];

    const res = await compactMessages(messages, stub, { preserveRecentMessages: 1, truncateHeadChars: 100 });
    assert.equal(res.stats.callsDropped, 1);
    assert.equal(res.stats.resultsDropped, 1);
    assert.ok(res.stats.reductionRatio > 0.7);
    assert.equal(res.messages[0]?.text, "Fix auth bug. Never touch generated files.");
    assert.match(JSON.stringify(seenState), /head: export function login/);
  });

  it("loads Claude Code / Antigravity JSONL transcripts and runs all MCP server tools", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jev-sidecar-test-"));
    try {
      const jsonlPath = join(dir, "transcript.jsonl");
      const lines = [
        JSON.stringify({ type: "user", message: { role: "user", content: "Inspect server logs" } }),
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "Bash", input: { cmd: "cat app.log" } }] },
        }),
        JSON.stringify({
          type: "user",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: "INFO ok\n".repeat(400) }] },
        }),
        JSON.stringify({ type: "assistant", message: { role: "assistant", content: "Logs are healthy." } }),
      ];
      await writeFile(jsonlPath, lines.join("\n") + "\n", "utf8");

      const loaded = await loadTranscriptFile(jsonlPath);
      assert.equal(loaded.length, 4);

      const options = {
        registry: new CapabilityRegistry(join(dir, "capabilities")),
        store: new ReceiptStore(dir),
        policy: { min_confidence: 0.1 },
        provider: new DemoJevProvider(),
      };

      // Negotiate modern MCP protocol version (2025-03-26)
      const initRes = await handleMcpMessage(
        { id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
        options,
      );
      assert.equal((initRes?.result as { protocolVersion: string }).protocolVersion, "2025-03-26");

      const listRes = await handleMcpMessage({ id: 2, method: "tools/list" }, options);
      const toolNames = ((listRes?.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
      assert.deepEqual(toolNames, [
        "jev_route",
        "jev_plan",
        "jev_evaluate",
        "jev_compact",
        "jev_capabilities",
        "jev_report_outcome",
      ]);

      const routeRes = await handleMcpMessage(
        {
          id: 3,
          method: "tools/call",
          params: {
            name: "jev_route",
            arguments: {
              request: "Search web documentation",
              candidates: [
                normalizeCapability({ name: "search_web", description: "Search web documentation" }),
                normalizeCapability({ name: "run_sql", description: "Run SQL queries" }),
              ],
            },
          },
        },
        options,
      );
      const routePayload = (routeRes?.result as { structuredContent: { decision_id: string; decision: { selected: string } } }).structuredContent;
      assert.equal(routePayload.decision.selected, "search_web");

      const outcomeRes = await handleMcpMessage(
        {
          id: 4,
          method: "tools/call",
          params: {
            name: "jev_report_outcome",
            arguments: { target_id: routePayload.decision_id, status: "succeeded" },
          },
        },
        options,
      );
      assert.equal((outcomeRes?.result as { isError: boolean }).isError, false);

      const compactRes = await handleMcpMessage(
        {
          id: 5,
          method: "tools/call",
          params: {
            name: "jev_compact",
            arguments: { transcript_path: jsonlPath, preserve_recent_messages: 1 },
          },
        },
        options,
      );
      assert.equal((compactRes?.result as { isError: boolean }).isError, false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
