import { createHash, randomUUID } from "node:crypto";
import type { JsonSchema } from "./types.js";

export function makeId(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, stableValue(v)]),
    );
  }
  return value;
}

export function stableJson(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

export function sha256(value: unknown): string {
  return `sha256:${createHash("sha256").update(stableJson(value)).digest("hex")}`;
}

export function clamp(value: number, min = 0, max = 1): number {
  return Math.min(max, Math.max(min, value));
}

export function compactError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

/**
 * Unicode-aware token estimator (handles English, Vietnamese diacritics, CJK, and dense JSON).
 * Calibrated slightly conservative to stay safely under Jev's 32k request token limit.
 */
const TOKEN_PIECES = /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{L}+|\d+|[^\s\p{L}\d]/gu;

export function estimateTokens(text: string): number {
  let tokens = 0;
  for (const [piece] of text.matchAll(TOKEN_PIECES)) {
    const first = piece.charCodeAt(0);
    if (first >= 48 && first <= 57) {
      tokens += piece.length / 2;
    } else if (/^\p{L}+$/u.test(piece)) {
      // CJK single ideograph ~1.1 tokens; Latin/Vietnamese words ~1 token per 5 letters
      if (piece.length === 1 && first > 0x2e80) {
        tokens += 1.1;
      } else {
        const hasNonAscii = /[^\x00-\x7f]/.test(piece);
        const step = hasNonAscii ? 4 : 6;
        tokens += 1 + Math.floor((piece.length - 1) / step);
      }
    } else {
      tokens += 0.9;
    }
  }
  return Math.ceil(tokens);
}

export function validateJsonInput(value: unknown, schema: JsonSchema | undefined, path = "$"): string[] {
  if (!schema) return [];
  const errors: string[] = [];
  const type = schema.type;
  if (type && !matchesType(value, type)) errors.push(`${path} must be ${type}`);
  if (Array.isArray(schema.enum) && !schema.enum.some((c) => stableJson(c) === stableJson(value))) {
    errors.push(`${path} must match one of enum values`);
  }
  if (type === "object" && isRecord(value)) {
    for (const required of schema.required ?? []) {
      if (!(required in value)) errors.push(`${path}.${required} is required`);
    }
    for (const [key, childSchema] of Object.entries(schema.properties ?? {})) {
      if (key in value) errors.push(...validateJsonInput(value[key], childSchema, `${path}.${key}`));
    }
  }
  if (type === "array" && Array.isArray(value) && schema.items) {
    value.forEach((item, index) => errors.push(...validateJsonInput(item, schema.items, `${path}[${index}]`)));
  }
  return errors;
}

function matchesType(value: unknown, type: string): boolean {
  if (type === "object") return isRecord(value);
  if (type === "array") return Array.isArray(value);
  if (type === "string") return typeof value === "string";
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "integer") return typeof value === "number" && Number.isInteger(value);
  if (type === "boolean") return typeof value === "boolean";
  if (type === "null") return value === null;
  return true;
}

/** Run async tasks with a hard concurrency cap (fixes unbounded Promise.all). */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const limit = Math.max(1, Math.floor(concurrency));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (true) {
      const current = nextIndex++;
      if (current >= items.length) return;
      results[current] = await worker(items[current]!, current);
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => runWorker()));
  return results;
}
