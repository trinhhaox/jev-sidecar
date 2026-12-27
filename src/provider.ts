import type {
  CapabilityManifest,
  JevChoiceAnswer,
  JevNoulAnswer,
  JevProvider,
  JevQuestion,
  JevRawResponse,
  JevRequestPayload,
  JevScoreAnswer,
  ProviderKind,
} from "./types.js";
import { clamp, isRecord } from "./utils.js";

export const DEFAULT_TOOL_QUESTION = "tool";
export const DEFAULT_QUESTION_INSTRUCTIONS =
  "Which single capability should handle this request? Choose only from the supplied options.";
export const TYPESAFE_DEFAULT_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
export const OPENROUTER_DECISIONS_ENDPOINT = "https://openrouter.ai/api/alpha/decisions";

export class JevProviderError extends Error {
  constructor(
    public readonly code: "jev_auth_error" | "jev_timeout" | "jev_malformed_response" | "jev_http_error",
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "JevProviderError";
  }
}

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host === "::1" || host === "[::1]") return true;
  return /^127(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]\d|\d)){3}$/.test(host);
}

export function validateEndpoint(endpoint: string): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error(`Invalid Jev endpoint URL: "${endpoint}"`);
  }
  if (url.protocol === "https:") return endpoint;
  if (url.protocol === "http:" && isLoopbackHost(url.hostname)) return endpoint;
  throw new Error(
    `Insecure Jev endpoint rejected: "${endpoint}". Use HTTPS or loopback (localhost / 127.0.0.1 / [::1]).`,
  );
}

export function describeCapability(candidate: CapabilityManifest): string {
  const metadata = candidate.metadata ?? {};
  const keys = ["provider", "model", "server", "latency_class", "cost_class", "tags"];
  const hints = keys
    .filter((k) => metadata[k] !== undefined)
    .map((k) => `${k}=${String(metadata[k])}`)
    .join(", ");
  return `${candidate.name}: ${candidate.description} [type=${candidate.type}${hints ? `; ${hints}` : ""}]`;
}

export function buildQuestionsPayload(request: JevRequestPayload): Record<string, Record<string, unknown>> {
  const candidates = request.candidates ?? [];
  const requested: Record<string, JevQuestion> = request.questions ?? { [DEFAULT_TOOL_QUESTION]: {} };
  return Object.fromEntries(
    Object.entries(requested).map(([key, question]) => {
      const type = question.type ?? "choice";
      if (type === "score") {
        if (!Array.isArray(question.criteria) || question.criteria.length === 0) {
          throw new Error(`questions.${key}: score questions require a non-empty criteria array`);
        }
        return [
          key,
          {
            type: "score",
            instructions: question.instructions ?? DEFAULT_QUESTION_INSTRUCTIONS,
            criteria: question.criteria,
          },
        ];
      }
      if (type === "noul") {
        const payload: Record<string, unknown> = {
          type: "noul",
          instructions: question.instructions ?? DEFAULT_QUESTION_INSTRUCTIONS,
        };
        if (question.criteria !== undefined) payload.criteria = question.criteria;
        return [key, payload];
      }
      const criteria =
        question.criteria ??
        Object.fromEntries(candidates.map((candidate) => [candidate.id, describeCapability(candidate)]));
      if (Object.keys(criteria).length === 0) {
        throw new Error(`questions.${key}: choice questions need at least one criterion`);
      }
      return [
        key,
        {
          type: "choice",
          instructions: question.instructions ?? DEFAULT_QUESTION_INSTRUCTIONS,
          criteria,
        },
      ];
    }),
  );
}

async function fetchJsonWithRetry(
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  timeoutMs: number,
  providerLabel: string,
): Promise<Record<string, unknown>> {
  const maxAttempts = 3;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error: unknown) {
      if (error instanceof DOMException && error.name === "TimeoutError") {
        throw new JevProviderError("jev_timeout", `${providerLabel} timed out after ${timeoutMs}ms`);
      }
      throw new JevProviderError("jev_http_error", error instanceof Error ? error.message : String(error));
    }

    if ((response.status === 429 || response.status === 503 || response.status === 529) && attempt < maxAttempts - 1) {
      await new Promise((r) => setTimeout(r, 400 * 2 ** attempt));
      continue;
    }
    if (response.status === 401 || response.status === 403) {
      throw new JevProviderError("jev_auth_error", `${providerLabel} rejected API key`, response.status);
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new JevProviderError(
        "jev_http_error",
        `${providerLabel} returned HTTP ${response.status}: ${text.slice(0, 240)}`,
        response.status,
      );
    }
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new JevProviderError("jev_malformed_response", `${providerLabel} returned malformed JSON`);
    }
    if (!isRecord(parsed) || !isRecord(parsed.answers)) {
      throw new JevProviderError("jev_malformed_response", `${providerLabel} response missing answers object`);
    }
    return parsed;
  }
  throw new JevProviderError("jev_http_error", `${providerLabel} unavailable after retries`);
}

export class TypeSafeJevProvider implements JevProvider {
  readonly name = "typesafe";
  readonly model: string;
  private readonly endpoint: string;
  private readonly timeoutMs: number;

  constructor(
    private readonly apiKey: string,
    options: { endpoint?: string; model?: string; timeoutMs?: number } = {},
  ) {
    this.endpoint = validateEndpoint(options.endpoint ?? TYPESAFE_DEFAULT_ENDPOINT);
    this.model = options.model ?? "jev-latest";
    this.timeoutMs = options.timeoutMs ?? 20_000;
  }

  async decide(request: JevRequestPayload): Promise<JevRawResponse> {
    return fetchJsonWithRetry(
      this.endpoint,
      {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      {
        state: request.state,
        model: request.model ?? this.model,
        questions: buildQuestionsPayload(request),
      },
      this.timeoutMs,
      "TypeSafe Jev",
    );
  }
}

export class OpenRouterJevProvider implements JevProvider {
  readonly name: string;
  readonly model: string;
  private readonly endpoint: string;
  private readonly timeoutMs: number;

  constructor(
    private readonly apiKey: string,
    options: { endpoint?: string; model?: string; timeoutMs?: number } = {},
  ) {
    this.endpoint = validateEndpoint(options.endpoint ?? OPENROUTER_DECISIONS_ENDPOINT);
    this.model = options.model ?? "~typesafe/jev-latest";
    this.name = `openrouter:${this.model}`;
    this.timeoutMs = options.timeoutMs ?? 25_000;
  }

  async decide(request: JevRequestPayload): Promise<JevRawResponse> {
    const envelope = await fetchJsonWithRetry(
      this.endpoint,
      {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://github.com/trinhhaox/jev-sidecar",
        "X-OpenRouter-Title": "Jev Sidecar",
      },
      {
        state: request.state,
        model: request.model ?? this.model,
        questions: buildQuestionsPayload(request),
      },
      this.timeoutMs,
      "OpenRouter Decisions",
    );
    return {
      ...envelope,
      model: typeof envelope.model === "string" ? envelope.model : this.model,
      answers: envelope.answers as Record<string, unknown>,
      usage: isRecord(envelope.usage) ? envelope.usage : undefined,
      _openrouter: { id: envelope.id, provider: "openrouter", model: envelope.model },
    };
  }
}

/** Deterministic offline demo provider supporting Choice, Score, and Noul. */
export class DemoJevProvider implements JevProvider {
  readonly name = "jev-sidecar-demo";
  readonly model = "jev-sidecar-demo";

  async decide(request: JevRequestPayload): Promise<JevRawResponse> {
    const stateText = toText(request.state);
    const requestTokens = tokenize(stateText);
    const questions = buildQuestionsPayload(request);
    const answers: Record<string, unknown> = {};

    for (const [key, q] of Object.entries(questions)) {
      const type = q.type;
      if (type === "choice") {
        const criteria = q.criteria as Record<string, unknown>;
        const scored = Object.entries(criteria).map(([id, desc]) => ({
          id,
          score: overlap(requestTokens, tokenize(toText(desc))) + 0.01,
        }));
        const total = scored.reduce((s, item) => s + item.score, 0);
        const probabilities = Object.fromEntries(scored.map((item) => [item.id, item.score / total]));
        const best = [...scored].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))[0]!;
        const top = probabilities[best.id] ?? 0;
        const confidence =
          scored.length <= 1 ? 1 : clamp((top - 1 / scored.length) / Math.max(1 - 1 / scored.length, 0.0001));
        answers[key] = { type: "choice", choice: best.id, probabilities, confidence };
      } else if (type === "score") {
        const levels = q.criteria as unknown[];
        const scores = levels.map((lvl) => overlap(requestTokens, tokenize(toText(lvl))) + 0.01);
        const total = scores.reduce((s, x) => s + x, 0);
        const probabilities = Object.fromEntries(scores.map((s, i) => [String(i), total ? s / total : 0]));
        const expected = scores.reduce((s, x, i) => s + i * (total ? x / total : 0), 0);
        answers[key] = {
          type: "score",
          score: expected,
          probabilities,
          confidence: 0.85,
          legend: Object.fromEntries(levels.map((l, i) => [String(i), l])),
        };
      } else if (type === "noul") {
        const instructionText = toText(q.instructions ?? "");
        const criteria = isRecord(q.criteria) ? q.criteria : undefined;
        if (criteria?.true !== undefined || criteria?.false !== undefined) {
          const tScore = overlap(requestTokens, tokenize(toText(criteria.true ?? "true"))) + 0.01;
          const fScore = overlap(requestTokens, tokenize(toText(criteria.false ?? "false"))) + 0.01;
          answers[key] = { type: "noul", noul: clamp(tScore / (tScore + fScore)) };
        } else {
          // Heuristic for compaction noul questions in demo mode
          const instrTokens = tokenize(instructionText);
          const shared = overlap(requestTokens, instrTokens);
          const ratio = clamp(0.25 + Math.min(shared, 6) * 0.11, 0.05, 0.95);
          answers[key] = { type: "noul", noul: Number(ratio.toFixed(3)) };
        }
      }
    }

    return {
      model: this.model,
      answers,
      usage: { input_tokens: Math.ceil(stateText.length / 4), output_tokens: 0 },
    };
  }
}

export interface CreateProviderOptions {
  provider?: ProviderKind;
  apiKey?: string;
  endpoint?: string;
  model?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export function resolveProviderInfo(
  kind: ProviderKind = "auto",
  env: NodeJS.ProcessEnv = process.env,
): { provider: "typesafe" | "openrouter" | "demo"; keyEnv: string | null } {
  const requested = kind || "auto";
  if (requested === "demo") return { provider: "demo", keyEnv: null };
  if (requested === "typesafe") {
    const keyEnv = env.TYPESAFE_API_KEY?.trim() ? "TYPESAFE_API_KEY" : "JEV_API_KEY";
    return { provider: "typesafe", keyEnv };
  }
  if (requested === "openrouter") {
    return { provider: "openrouter", keyEnv: "OPENROUTER_API_KEY" };
  }
  // auto: TYPESAFE_API_KEY / JEV_API_KEY -> OPENROUTER_API_KEY -> demo
  if (env.TYPESAFE_API_KEY?.trim()) return { provider: "typesafe", keyEnv: "TYPESAFE_API_KEY" };
  if (env.JEV_API_KEY?.trim()) return { provider: "typesafe", keyEnv: "JEV_API_KEY" };
  if (env.OPENROUTER_API_KEY?.trim()) return { provider: "openrouter", keyEnv: "OPENROUTER_API_KEY" };
  return { provider: "demo", keyEnv: null };
}

export function createProvider(options: CreateProviderOptions = {}): JevProvider {
  const env = options.env ?? process.env;
  const kind = (options.provider ?? (env.JEV_SIDECAR_PROVIDER as ProviderKind | undefined) ?? "auto");
  const info = resolveProviderInfo(kind, env);

  if (info.provider === "demo") return new DemoJevProvider();

  const apiKey = options.apiKey?.trim() || (info.keyEnv ? env[info.keyEnv]?.trim() : undefined);
  if (!apiKey) {
    throw new Error(
      `Missing ${info.keyEnv}. Export TYPESAFE_API_KEY, JEV_API_KEY, or OPENROUTER_API_KEY (or use provider="demo" for offline testing).`,
    );
  }

  if (info.provider === "openrouter") {
    return new OpenRouterJevProvider(apiKey, {
      endpoint: options.endpoint ?? env.JEV_API_URL,
      model: options.model ?? env.JEV_MODEL ?? "~typesafe/jev-latest",
      timeoutMs: options.timeoutMs,
    });
  }

  return new TypeSafeJevProvider(apiKey, {
    endpoint: options.endpoint ?? env.JEV_API_URL,
    model: options.model ?? env.JEV_MODEL ?? "jev-latest",
    timeoutMs: options.timeoutMs,
  });
}

// --- Typed answer extractors ---

export function getChoiceAnswer(raw: JevRawResponse, key: string = DEFAULT_TOOL_QUESTION): JevChoiceAnswer {
  const answer = raw.answers?.[key];
  if (!isRecord(answer)) throw new JevProviderError("jev_malformed_response", `Missing answers.${key}`);
  if (answer.type !== "choice" || typeof answer.choice !== "string" || !isRecord(answer.probabilities)) {
    throw new JevProviderError("jev_malformed_response", `answers.${key} is not a valid Choice answer`);
  }
  const probabilities: Record<string, number> = {};
  for (const [k, v] of Object.entries(answer.probabilities)) {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) {
      throw new JevProviderError("jev_malformed_response", `Invalid probability for ${k}`);
    }
    probabilities[k] = v;
  }
  const confidence =
    typeof answer.confidence === "number" ? answer.confidence : Math.max(...Object.values(probabilities), 0);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    throw new JevProviderError("jev_malformed_response", `Invalid confidence for answers.${key}`);
  }
  return { ...(answer as JevChoiceAnswer), type: "choice", choice: answer.choice, probabilities, confidence };
}

export function getScoreAnswer(raw: JevRawResponse, key: string): JevScoreAnswer {
  const answer = raw.answers?.[key];
  if (!isRecord(answer)) throw new JevProviderError("jev_malformed_response", `Missing answers.${key}`);
  if (answer.type !== "score" || typeof answer.score !== "number" || !Number.isFinite(answer.score) || answer.score < 0) {
    throw new JevProviderError("jev_malformed_response", `answers.${key} is not a valid Score answer`);
  }
  return { ...(answer as JevScoreAnswer), type: "score", score: answer.score };
}

export function getNoulAnswer(raw: JevRawResponse, key: string): JevNoulAnswer {
  const answer = raw.answers?.[key];
  if (!isRecord(answer)) throw new JevProviderError("jev_malformed_response", `Missing answers.${key}`);
  const val = answer.noul;
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0 || val > 1) {
    throw new JevProviderError("jev_malformed_response", `answers.${key} is not a valid Noul answer`);
  }
  return { ...(answer as JevNoulAnswer), type: "noul", noul: val };
}

function toText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
}

function tokenize(value: string): Set<string> {
  return new Set(value.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? []);
}

function overlap(a: Set<string>, b: Set<string>): number {
  let hits = 0;
  for (const token of a) if (b.has(token)) hits++;
  return hits;
}
