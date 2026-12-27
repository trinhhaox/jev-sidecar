import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { CompactResult, OutcomeRecord, RoutePlanResult, RouteResult } from "./types.js";

export class ReceiptStore {
  constructor(public readonly root = ".jev-sidecar") {}

  decisionsDir(): string {
    return join(this.root, "decisions");
  }

  plansDir(): string {
    return join(this.root, "plans");
  }

  compactionsDir(): string {
    return join(this.root, "compactions");
  }

  outcomesDir(): string {
    return join(this.root, "outcomes");
  }

  async saveDecision(result: RouteResult): Promise<string> {
    return this.writeExclusive(this.decisionsDir(), `${sanitizeId(result.decision_id)}.json`, result);
  }

  async savePlan(result: RoutePlanResult): Promise<string> {
    return this.writeExclusive(this.plansDir(), `${sanitizeId(result.plan_id)}.json`, result);
  }

  async saveCompaction(result: CompactResult): Promise<string> {
    // Store summary stats + decisions without duplicating huge message payloads
    const receipt = {
      compaction_id: result.compaction_id,
      stats: result.stats,
      decisions: result.decisions,
    };
    return this.writeExclusive(this.compactionsDir(), `${sanitizeId(result.compaction_id)}.json`, receipt);
  }

  async saveOutcome(record: OutcomeRecord): Promise<string> {
    return this.writeExclusive(this.outcomesDir(), `${sanitizeId(record.outcome_id)}.json`, record);
  }

  async readReceipt(kind: "decisions" | "plans" | "compactions" | "outcomes", id: string): Promise<string> {
    const dir = resolve(this.root, kind);
    const filename = basename(id.endsWith(".json") ? id : `${id}.json`);
    const target = resolve(dir, filename);
    if (!target.startsWith(`${dir}/`) && target !== dir) {
      throw new Error(`Invalid receipt id: ${id}`);
    }
    return readFile(target, "utf8");
  }

  private async writeExclusive(dir: string, filename: string, payload: unknown): Promise<string> {
    await mkdir(dir, { recursive: true });
    const fullPath = join(dir, filename);
    await writeFile(fullPath, `${JSON.stringify(payload, null, 2)}\n`, { flag: "wx" });
    return fullPath;
  }
}

function sanitizeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, "_");
}
