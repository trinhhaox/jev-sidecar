import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { getNoulAnswer } from "./provider.js";
import type {
  CompactCallDecision,
  CompactMessage,
  CompactOptions,
  CompactResult,
  CompactToolCall,
  CompactToolResult,
  CompactToolUse,
  JevProvider,
  JevQuestion,
} from "./types.js";
import { estimateTokens, isRecord, makeId, mapWithConcurrency } from "./utils.js";

const STATE_CONTEXT =
  "A coding assistant conversation is being compacted to free context. `history` is the conversation oldest-first; each tool result carries its status, size, and a short head preview. Decide for each tool call whether the call itself and/or its full verbatim output still need to stay in history. Dropped items are deleted permanently, though the assistant can re-run read-only tools if needed.";

const INPUT_CHARS = [1000, 200, 60] as const;
const TEXT_HEAD = 400;
const TEXT_TAIL = 150;
const REQUEST_OVERHEAD_TOKENS = 24;

interface HistoryEntry {
  i: number;
  role: "user" | "assistant";
  text: string;
  tool_calls?: Array<{ id: string; tool: string; input: string; result: string }> | string[];
}

interface ResolvedCompactOptions {
  goal: string;
  keepThreshold: number;
  preserveRecentMessages: number;
  maxStateTokens: number;
  maxRequestTokens: number;
  truncateHeadChars: number;
  previewChars: number;
  maxConcurrency: number;
}

export function resolveCompactOptions(options: CompactOptions = {}): ResolvedCompactOptions {
  return {
    goal: options.goal ?? "",
    keepThreshold: finiteOr(options.keepThreshold, 0.5),
    preserveRecentMessages: Math.max(0, Math.floor(finiteOr(options.preserveRecentMessages, 6))),
    maxStateTokens: Math.max(500, Math.floor(finiteOr(options.maxStateTokens, 25_000))),
    maxRequestTokens: Math.max(1000, Math.floor(finiteOr(options.maxRequestTokens, 30_000))),
    truncateHeadChars: Math.max(0, Math.floor(finiteOr(options.truncateHeadChars, 300))),
    previewChars: Math.max(0, Math.floor(finiteOr(options.previewChars, 150))),
    maxConcurrency: Math.max(1, Math.floor(finiteOr(options.maxConcurrency, 4))),
  };
}

export async function compactMessages(
  messages: readonly CompactMessage[],
  provider: JevProvider,
  options: CompactOptions = {},
): Promise<CompactResult> {
  const started = Date.now();
  const resolved = resolveCompactOptions(options);
  const calls = collectToolCalls(messages, resolved.preserveRecentMessages, resolved.previewChars);
  const candidates = calls.filter((c) => !c.pinned);
  const charsBefore = messages.reduce((sum, m) => sum + messageChars(m), 0);

  let stateTokens = 0;
  let stateStage = "";
  let batches: CompactToolCall[][] = [];
  const answers = new Map<string, { keepCall: number; keepResult: number }>();

  if (candidates.length > 0) {
    const fitted = fitState(messages, calls, resolved);
    stateTokens = fitted.tokens;
    stateStage = fitted.stage;
    batches = batchCalls(candidates, stateTokens, resolved.maxRequestTokens);

    const batchMaps = await mapWithConcurrency(batches, resolved.maxConcurrency, async (batch) => {
      const questions: Record<string, JevQuestion> = Object.assign({}, ...batch.map(questionsFor));
      const raw = await provider.decide({ state: fitted.state, questions });
      return new Map(
        batch.map((call) => [
          call.id,
          {
            keepCall: getNoulAnswer(raw, `call_${call.id}`).noul,
            keepResult: getNoulAnswer(raw, `result_${call.id}`).noul,
          },
        ]),
      );
    });

    for (const m of batchMaps) {
      for (const [id, ans] of m) answers.set(id, ans);
    }
  }

  const decisions: CompactCallDecision[] = calls.map((call) => {
    const ans = answers.get(call.id) ?? { keepCall: 1, keepResult: 1 };
    if (call.pinned) {
      return { id: call.id, tool: call.tool, ...ans, action: "keep", reason: "pinned" };
    }
    if (ans.keepResult >= resolved.keepThreshold) {
      return { id: call.id, tool: call.tool, ...ans, action: "keep", reason: "kept" };
    }
    if (ans.keepCall >= resolved.keepThreshold) {
      return { id: call.id, tool: call.tool, ...ans, action: "drop_result", reason: "result_dropped" };
    }
    return { id: call.id, tool: call.tool, ...ans, action: "drop_call", reason: "call_dropped" };
  });

  const kept = applyDecisions(messages, decisions, calls, resolved.truncateHeadChars);
  const charsAfter = kept.reduce((sum, m) => sum + messageChars(m), 0);
  const reductionRatio = charsBefore === 0 ? 0 : Number(((charsBefore - charsAfter) / charsBefore).toFixed(4));

  return {
    compaction_id: makeId("cmp"),
    messages: kept,
    decisions,
    stats: {
      messagesBefore: messages.length,
      messagesAfter: kept.length,
      charsBefore,
      charsAfter,
      reductionRatio,
      calls: calls.length,
      kept: decisions.filter((d) => d.reason === "kept").length,
      resultsDropped: decisions.filter((d) => d.reason === "result_dropped").length,
      callsDropped: decisions.filter((d) => d.reason === "call_dropped").length,
      pinned: decisions.filter((d) => d.reason === "pinned").length,
      stateTokens,
      stateStage,
      requests: batches.length,
      ms: Date.now() - started,
      provider: provider.name,
    },
  };
}

/**
 * Load transcript from JSON array or JSONL (supports Antigravity transcript.jsonl
 * and Claude Code session JSONL formats).
 */
export async function loadTranscriptFile(filePath: string): Promise<CompactMessage[]> {
  const raw = await readFile(resolve(filePath), "utf8");
  const trimmed = raw.trim();
  if (!trimmed) return [];

  let records: unknown[];
  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed)) throw new Error("Transcript JSON must be an array");
    records = parsed;
  } else {
    records = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line) as unknown;
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  }

  const messages: CompactMessage[] = [];
  for (const item of records) {
    const normalized = normalizeTranscriptRecord(item);
    if (normalized) messages.push(normalized);
  }
  return messages;
}

function normalizeTranscriptRecord(item: unknown): CompactMessage | null {
  if (!isRecord(item)) return null;

  // Already in CompactMessage format
  if ((item.role === "user" || item.role === "assistant") && typeof item.text === "string" && Array.isArray(item.toolUses)) {
    return item as unknown as CompactMessage;
  }

  // Claude Code / Anthropic JSONL format: { type: "user"|"assistant", message: { role, content: [...] } }
  const msg = isRecord(item.message) ? item.message : item;
  const roleRaw = msg.role ?? item.role ?? item.type;
  if (roleRaw !== "user" && roleRaw !== "assistant") return null;

  const textParts: string[] = [];
  const toolUses: CompactToolUse[] = [];
  const toolResults: CompactToolResult[] = [];

  if (typeof msg.content === "string") {
    textParts.push(msg.content);
  } else if (Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (!isRecord(block)) continue;
      if (block.type === "text" && typeof block.text === "string") {
        textParts.push(block.text);
      } else if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
        toolUses.push({
          tool_use_id: block.id,
          tool: block.name,
          input: isRecord(block.input) ? block.input : {},
        });
      } else if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
        const resultText =
          typeof block.content === "string"
            ? block.content
            : Array.isArray(block.content)
              ? block.content
                  .map((c) => (isRecord(c) && typeof c.text === "string" ? c.text : JSON.stringify(c)))
                  .join("\n")
              : JSON.stringify(block.content ?? "");
        toolResults.push({
          tool_use_id: block.tool_use_id,
          text: resultText,
          isError: block.is_error === true,
        });
      }
    }
  } else if (typeof msg.text === "string") {
    textParts.push(msg.text);
  }

  const text = textParts.join("\n").trim();
  if (!text && toolUses.length === 0 && toolResults.length === 0) return null;

  return {
    role: roleRaw,
    text,
    toolUses,
    ...(toolResults.length > 0 ? { toolResults } : {}),
  };
}

function isPinned(index: number, total: number, preserveRecentMessages: number): boolean {
  return index === 0 || index >= total - preserveRecentMessages;
}

export function collectToolCalls(
  messages: readonly CompactMessage[],
  preserveRecentMessages: number,
  previewChars = 150,
): CompactToolCall[] {
  const results = new Map<string, { index: number; result: CompactToolResult }>();
  messages.forEach((msg, index) => {
    for (const res of msg.toolResults ?? []) {
      results.set(res.tool_use_id, { index, result: res });
    }
  });

  const calls: CompactToolCall[] = [];
  messages.forEach((msg, callIndex) => {
    for (const tool of msg.toolUses) {
      const found = results.get(tool.tool_use_id);
      if (!found) continue;
      const preview =
        previewChars > 0
          ? found.result.text.replace(/\s+/g, " ").trim().slice(0, previewChars)
          : "";
      calls.push({
        id: `t${calls.length + 1}`,
        tool_use_id: tool.tool_use_id,
        tool: tool.tool,
        input: tool.input,
        callIndex,
        resultIndex: found.index,
        resultChars: found.result.text.length,
        resultPreview: preview,
        isError: found.result.isError ?? false,
        pinned:
          isPinned(callIndex, messages.length, preserveRecentMessages) ||
          isPinned(found.index, messages.length, preserveRecentMessages),
      });
    }
  });
  return calls;
}

function questionsFor(call: CompactToolCall): Record<string, JevQuestion> {
  return {
    [`call_${call.id}`]: {
      type: "noul",
      instructions: `Tool call ${call.id} (${call.tool}) should stay in history: knowing this call and its input were executed still matters for next steps.`,
    },
    [`result_${call.id}`]: {
      type: "noul",
      instructions: `The full verbatim output of tool call ${call.id} (${call.tool}, ${call.resultChars} chars) should stay in history: its contents are still needed and re-running the tool would not suffice.`,
    },
  };
}

function batchCalls(
  calls: readonly CompactToolCall[],
  stateTokens: number,
  maxRequestTokens: number,
): CompactToolCall[][] {
  const budget = maxRequestTokens - stateTokens - REQUEST_OVERHEAD_TOKENS;
  const batches: CompactToolCall[][] = [];
  let current: CompactToolCall[] = [];
  let currentTokens = 0;

  for (const call of calls) {
    const tokens = estimateTokens(JSON.stringify(questionsFor(call)));
    if (current.length > 0 && currentTokens + tokens > budget) {
      batches.push(current);
      current = [];
      currentTokens = 0;
    }
    if (current.length === 0 && tokens > budget) {
      throw new Error(`State leaves no room for questions (~${stateTokens} of ${maxRequestTokens} tokens)`);
    }
    current.push(call);
    currentTokens += tokens;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

function fitState(
  messages: readonly CompactMessage[],
  calls: readonly CompactToolCall[],
  options: ResolvedCompactOptions,
): { state: { context: string; goal: string; history: HistoryEntry[] }; tokens: number; stage: string } {
  const goal = options.goal || goalFromMessages(messages);
  const stateOf = (history: HistoryEntry[]) => ({ context: STATE_CONTEXT, goal, history });
  const entryTokens = (entry: HistoryEntry) => estimateTokens(JSON.stringify(entry)) + 1;
  const baseTokens = estimateTokens(JSON.stringify(stateOf([])));

  const byMessage = new Map<number, CompactToolCall[]>();
  for (const call of calls) {
    byMessage.set(call.callIndex, [...(byMessage.get(call.callIndex) ?? []), call]);
  }

  let history: HistoryEntry[] = [];
  let perEntry: number[] = [];
  let tokens = 0;

  const rebuild = (inputChars: number, includePreview: boolean) => {
    history = [];
    messages.forEach((msg, i) => {
      const toolCalls = (byMessage.get(i) ?? []).map((call) => ({
        id: call.id,
        tool: call.tool,
        input: truncateStr(safeJson(call.input), inputChars),
        result:
          includePreview && call.resultPreview
            ? `${call.isError ? "error" : "ok"}, ${call.resultChars} chars | head: ${call.resultPreview}`
            : `${call.isError ? "error" : "ok"}, ${call.resultChars} chars (omitted)`,
      }));
      if (msg.text.trim().length === 0 && toolCalls.length === 0) return;
      const entry: HistoryEntry = { i, role: msg.role, text: msg.text };
      if (toolCalls.length > 0) entry.tool_calls = toolCalls;
      history.push(entry);
    });
    perEntry = history.map(entryTokens);
    tokens = baseTokens + perEntry.reduce((s, n) => s + n, 0);
  };

  const fits = () => tokens <= options.maxStateTokens;
  const shrink = (idx: number, fn: (e: HistoryEntry) => void) => {
    const entry = history[idx];
    if (!entry) return;
    fn(entry);
    const now = entryTokens(entry);
    tokens += now - (perEntry[idx] ?? 0);
    perEntry[idx] = now;
  };

  // Stage 1: full with result head previews
  rebuild(INPUT_CHARS[0], true);
  if (fits()) return { state: stateOf(history), tokens, stage: "full+preview" };

  // Stage 2: drop previews and shrink inputs
  for (const limit of INPUT_CHARS) {
    rebuild(limit, false);
    if (fits()) return { state: stateOf(history), tokens, stage: `inputs<=${limit}` };
  }

  const pinned = (e: HistoryEntry) => isPinned(e.i, messages.length, options.preserveRecentMessages);
  const indices = history.map((_, idx) => idx);
  const order = [...indices.filter((i) => !pinned(history[i]!)), ...indices.filter((i) => pinned(history[i]!))];

  // Stage 3: abridge long texts
  for (const idx of order) {
    const entry = history[idx]!;
    if (entry.text.length <= TEXT_HEAD + TEXT_TAIL + 40) continue;
    shrink(idx, (e) => {
      e.text = `${e.text.slice(0, TEXT_HEAD)}\n[… ${e.text.length - TEXT_HEAD - TEXT_TAIL} chars omitted …]\n${e.text.slice(-TEXT_TAIL)}`;
    });
    if (fits()) return { state: stateOf(history), tokens, stage: "texts abridged" };
  }

  // Stage 4: collapse old texts
  for (const idx of order) {
    const entry = history[idx]!;
    if (pinned(entry) || entry.text.length === 0) continue;
    const origLen = messages[entry.i]?.text.length ?? entry.text.length;
    shrink(idx, (e) => {
      e.text = `[… ${origLen} chars omitted …]`;
    });
    if (fits()) return { state: stateOf(history), tokens, stage: "old messages collapsed" };
  }

  // Stage 5: compact old tool calls to single line
  for (const idx of order) {
    const entry = history[idx]!;
    const own = byMessage.get(entry.i);
    if (pinned(entry) || !own) continue;
    shrink(idx, (e) => {
      e.tool_calls = own.map(
        (c) =>
          `${c.id} ${c.tool} ${truncateStr(safeJson(c.input), INPUT_CHARS[2])} -> ${c.isError ? "error" : "ok"} ${c.resultChars}ch`,
      );
    });
    if (fits()) return { state: stateOf(history), tokens, stage: "old calls compacted" };
  }

  // Stage 6: drop old call-less messages from state
  const dropped = new Set<number>();
  for (const idx of order) {
    const entry = history[idx]!;
    if (pinned(entry) || entry.tool_calls) continue;
    dropped.add(idx);
    tokens -= perEntry[idx] ?? 0;
    if (fits()) {
      return { state: stateOf(history.filter((_, i) => !dropped.has(i))), tokens, stage: "old messages left out" };
    }
  }

  // Stage 7: merge consecutive call-only entries
  const filtered = history.filter((_, i) => !dropped.has(i));
  const merged: HistoryEntry[] = [];
  for (const entry of filtered) {
    const prev = merged[merged.length - 1];
    const foldable = (e: HistoryEntry) => !pinned(e) && e.text.length === 0 && typeof e.tool_calls?.[0] === "string";
    if (prev && foldable(prev) && foldable(entry) && prev.role === entry.role) {
      prev.tool_calls = [...(prev.tool_calls as string[]), ...(entry.tool_calls as string[])];
      continue;
    }
    merged.push({ ...entry });
  }
  tokens = baseTokens + merged.reduce((s, e) => s + entryTokens(e), 0);
  if (fits()) return { state: stateOf(merged), tokens, stage: "old calls merged" };

  throw new Error(`History too large for Jev (~${tokens} tokens after truncation, limit ${options.maxStateTokens})`);
}

function applyDecisions(
  messages: readonly CompactMessage[],
  decisions: readonly CompactCallDecision[],
  calls: readonly CompactToolCall[],
  headChars: number,
): CompactMessage[] {
  const byId = new Map(calls.map((c) => [c.id, c]));
  const actions = new Map<string, CompactCallDecision["action"]>();
  for (const d of decisions) {
    const call = byId.get(d.id);
    if (call && d.action !== "keep") actions.set(call.tool_use_id, d.action);
  }

  const kept: CompactMessage[] = [];
  for (const msg of messages) {
    const touched =
      msg.toolUses.some((t) => actions.has(t.tool_use_id)) ||
      (msg.toolResults ?? []).some((r) => actions.has(r.tool_use_id));
    if (!touched) {
      kept.push(msg);
      continue;
    }
    const toolUses = msg.toolUses
      .filter((t) => actions.get(t.tool_use_id) !== "drop_call")
      .map((t) => {
        if (actions.get(t.tool_use_id) !== "drop_result") return t;
        const text = truncateResultText(t.text ?? "", t.isError ?? false, headChars);
        return text === (t.text ?? "") ? t : { ...t, text };
      });
    const toolResults = (msg.toolResults ?? [])
      .filter((r) => actions.get(r.tool_use_id) !== "drop_call")
      .map((r) => {
        if (actions.get(r.tool_use_id) !== "drop_result") return r;
        const text = truncateResultText(r.text, r.isError ?? false, headChars);
        return text === r.text ? r : { ...r, text };
      });

    if (msg.text.trim().length === 0 && toolUses.length === 0 && toolResults.length === 0) continue;
    kept.push({
      role: msg.role,
      text: msg.text,
      toolUses,
      ...(toolResults.length > 0 ? { toolResults } : {}),
    });
  }
  return kept;
}

function truncateResultText(text: string, isError: boolean, headChars: number): string {
  if (text.length <= headChars + 120) return text;
  const head = headChars > 0 ? `${text.slice(0, headChars)}\n` : "";
  return `${head}[jev-sidecar truncated ${text.length - headChars} chars of tool result${isError ? " (error)" : ""}; re-run tool if needed]`;
}

function goalFromMessages(messages: readonly CompactMessage[]): string {
  return messages
    .filter((m) => m.role === "user" && m.text.trim().length > 0 && (m.toolResults ?? []).length === 0)
    .slice(-3)
    .map((m) => truncateStr(m.text, 500))
    .join("\n");
}

function messageChars(msg: CompactMessage): number {
  let total = msg.text.length;
  for (const t of msg.toolUses) total += safeJson(t.input).length;
  for (const r of msg.toolResults ?? []) total += r.text.length;
  return total;
}

function truncateStr(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 1))}…`;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return "[unserializable]";
  }
}

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}
