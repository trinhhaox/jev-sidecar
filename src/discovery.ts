import { execFile, spawn } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { parse } from "yaml";
import type { CapabilityManifest, JsonSchema } from "./types.js";
import { isRecord } from "./utils.js";

const execFileAsync = promisify(execFile);

// Accept modern and legacy MCP protocol versions (fixes JevRouter's strict 2024-11-05 lock)
const SUPPORTED_MCP_PROTOCOLS = new Set(["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"]);
const PREFERRED_MCP_PROTOCOL = "2025-03-26";

export async function discoverSkills(root: string): Promise<CapabilityManifest[]> {
  const absRoot = resolve(root);
  const files = await findFiles(absRoot, (name) => name === "SKILL.md");
  const result: CapabilityManifest[] = [];

  for (const file of files) {
    const source = await readFile(file, "utf8");
    const { frontmatter, body } = splitFrontmatter(source);
    const folder = basename(resolve(file, ".."));
    const parsed = isRecord(frontmatter) ? frontmatter : {};
    const rawId = String(parsed.id ?? parsed.name ?? folder)
      .trim()
      .replace(/\s+/g, "_");
    const description = String(parsed.description ?? firstParagraph(body) ?? `Skill from ${relative(absRoot, file)}`).trim();

    result.push({
      id: `skill.${rawId}`,
      name: String(parsed.name ?? rawId),
      type: "skill",
      version: String(parsed.version ?? "discovered"),
      description,
      verification: { status: "discovered", source: "skill_discovery" },
      ...(isRecord(parsed.input_schema) ? { input_schema: parsed.input_schema as JsonSchema } : {}),
      permissions: Array.isArray(parsed.permissions) ? parsed.permissions.map(String) : [],
      risk: { level: "low", categories: ["local_skill"] },
      availability: { available: true },
      policy: { requires_confirmation: false },
      metadata: { source: "skill_discovery", path: relative(absRoot, file) },
    });
  }
  return result.sort((a, b) => a.id.localeCompare(b.id));
}

export async function discoverClis(commands: string[], timeoutMs = 3_000): Promise<CapabilityManifest[]> {
  const result: CapabilityManifest[] = [];
  for (const raw of commands.map((c) => c.trim()).filter(Boolean)) {
    const command = raw.split(/\s+/)[0]!;
    let help = "";
    let available = true;
    let reason: string | undefined;
    try {
      const out = await execFileAsync(command, ["--help"], { timeout: timeoutMs, maxBuffer: 64 * 1024 });
      help = `${out.stdout}\n${out.stderr}`.trim();
    } catch (error) {
      available = false;
      reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
    }
    result.push({
      id: `cli.${command.replace(/[^a-zA-Z0-9._-]/g, "_")}`,
      name: command,
      type: "cli",
      version: "discovered",
      description: firstParagraph(help) ?? `CLI command ${command}`,
      verification: {
        status: available ? "verified" : "unknown",
        source: "cli_discovery",
        checked_at: new Date().toISOString(),
      },
      availability: { available, reason, command },
      risk: { level: "medium", categories: ["external_process"] },
      policy: { requires_confirmation: true },
      metadata: { source: "cli_discovery", help_excerpt: help.slice(0, 800) },
    });
  }
  return result.sort((a, b) => a.id.localeCompare(b.id));
}

export interface McpServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export async function discoverMcpConfig(filePath: string, timeoutMs = 8_000): Promise<CapabilityManifest[]> {
  const parsed = JSON.parse(await readFile(resolve(filePath), "utf8")) as {
    mcpServers?: Record<string, McpServerConfig>;
  };
  const servers = parsed.mcpServers ?? {};
  const result: CapabilityManifest[] = [];

  for (const [serverName, config] of Object.entries(servers)) {
    if (!config.command) continue;
    const tools = await listStdioMcpTools(config, timeoutMs);
    for (const tool of tools) {
      result.push({
        id: `mcp.${serverName}.${tool.name}`,
        name: tool.name,
        type: "mcp_tool",
        version: "discovered",
        description: tool.description ?? `MCP tool ${tool.name} from ${serverName}`,
        verification: { status: "discovered", source: "mcp_discovery" },
        ...(tool.inputSchema ? { input_schema: tool.inputSchema } : {}),
        permissions: [`mcp:${serverName}:read`],
        risk: { level: "medium", categories: ["external_tool"] },
        availability: { available: true },
        policy: { requires_confirmation: true },
        metadata: { source: "mcp_discovery", server: serverName },
      });
    }
  }
  return result.sort((a, b) => a.id.localeCompare(b.id));
}

async function listStdioMcpTools(
  config: McpServerConfig,
  timeoutMs: number,
): Promise<Array<{ name: string; description?: string; inputSchema?: JsonSchema }>> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(config.command, config.args ?? [], {
      env: { ...process.env, ...(config.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let buffer = "";
    let settled = false;
    let reqId = 1;
    let pending: { id: number; method: "initialize" | "tools/list" } = { id: reqId, method: "initialize" };
    const tools: Array<{ name: string; description?: string; inputSchema?: JsonSchema }> = [];
    const seenCursors = new Set<string>();

    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin.end();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      if (error) rejectPromise(error);
      else resolvePromise(tools);
    };

    const timer = setTimeout(() => finish(new Error(`MCP discovery timed out after ${timeoutMs}ms`)), timeoutMs);
    const write = (msg: Record<string, unknown>) => {
      if (!settled) child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
    };

    const requestTools = (cursor?: string) => {
      reqId += 1;
      pending = { id: reqId, method: "tools/list" };
      write({ id: reqId, method: "tools/list", params: cursor === undefined ? {} : { cursor } });
    };

    const handleLine = (line: string) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return; // Ignore non-JSON log lines on stdout if any
      }
      if (msg.id !== pending.id) return;
      if (isRecord(msg.error)) {
        finish(new Error(`MCP ${pending.method} failed: ${String(msg.error.message ?? "unknown")}`));
        return;
      }
      if (!isRecord(msg.result)) {
        finish(new Error(`MCP ${pending.method} missing result`));
        return;
      }
      if (pending.method === "initialize") {
        const version = String(msg.result.protocolVersion ?? "");
        if (version && !SUPPORTED_MCP_PROTOCOLS.has(version)) {
          // Warn-only tolerance: allow YYYY-MM-DD protocol versions rather than hard failing
          if (!/^\d{4}-\d{2}-\d{2}$/.test(version)) {
            finish(new Error(`Invalid MCP protocol version: ${version}`));
            return;
          }
        }
        write({ method: "notifications/initialized", params: {} });
        if (!isRecord(msg.result.capabilities) || !isRecord(msg.result.capabilities.tools)) {
          finish();
          return;
        }
        requestTools();
        return;
      }

      if (!Array.isArray(msg.result.tools)) {
        finish(new Error("MCP tools/list missing tools array"));
        return;
      }
      for (const item of msg.result.tools) {
        if (!isRecord(item) || typeof item.name !== "string" || !item.name) continue;
        tools.push({
          name: item.name,
          description: typeof item.description === "string" ? item.description : undefined,
          inputSchema: isRecord(item.inputSchema) ? (item.inputSchema as JsonSchema) : undefined,
        });
      }
      if (typeof msg.result.nextCursor === "string" && msg.result.nextCursor.length > 0) {
        if (seenCursors.has(msg.result.nextCursor)) {
          finish(new Error(`MCP cursor cycle: ${msg.result.nextCursor}`));
          return;
        }
        seenCursors.add(msg.result.nextCursor);
        requestTools(msg.result.nextCursor);
      } else {
        finish();
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim() && !settled) handleLine(line);
      }
    });
    child.on("error", (err) => finish(err));
    child.stdin.on("error", (err) => finish(err));
    child.on("close", (code) => {
      if (!settled) {
        if (buffer.trim()) handleLine(buffer.trim());
        if (!settled) finish(new Error(`MCP server exited with code ${String(code)} before discovery finished`));
      }
    });

    write({
      id: reqId,
      method: "initialize",
      params: {
        protocolVersion: PREFERRED_MCP_PROTOCOL,
        capabilities: {},
        clientInfo: { name: "jev-sidecar", version: "0.1.0" },
      },
    });
  });
}

async function findFiles(root: string, predicate: (name: string) => boolean): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const result: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const full = join(root, entry.name);
    if (entry.isDirectory()) result.push(...(await findFiles(full, predicate)));
    else if (entry.isFile() && predicate(entry.name)) result.push(full);
  }
  return result;
}

function splitFrontmatter(source: string): { frontmatter: unknown; body: string } {
  if (!source.startsWith("---")) return { frontmatter: null, body: source };
  const end = source.indexOf("\n---", 3);
  if (end < 0) return { frontmatter: null, body: source };
  try {
    return { frontmatter: parse(source.slice(3, end)), body: source.slice(end + 5) };
  } catch {
    return { frontmatter: null, body: source };
  }
}

function firstParagraph(source: string): string | undefined {
  return source
    .split(/\n\s*\n/)
    .map((p) => p.replace(/^#+\s+/, "").trim())
    .find(Boolean);
}
