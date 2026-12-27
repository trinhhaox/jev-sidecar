import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { parse } from "yaml";
import type {
  CapabilityInput,
  CapabilityManifest,
  CapabilityType,
  CapabilityVerification,
  RiskLevel,
  RouterPolicy,
} from "./types.js";
import { isRecord } from "./utils.js";

const CAPABILITY_TYPES = new Set<CapabilityType>(["skill", "mcp_tool", "cli", "model", "subagent", "plugin"]);
const RISK_LEVELS = new Set<RiskLevel>(["low", "medium", "high", "critical"]);
const INLINE_FIXED_FIELDS = ["verification", "availability", "version"] as const;

export const defaultPolicy: RouterPolicy = {
  min_confidence: 0.55,
  single_stage_max_candidates: 32,
  top_k: 8,
  allowed_risk_levels: ["low", "medium", "high"],
  required_permissions: [],
  confirmation_risk_levels: ["medium", "high", "critical"],
  allow_unavailable_fallback: false,
  require_verified_candidates: false,
};

export function validateManifest(input: unknown, source = "manifest"): CapabilityManifest {
  if (!isRecord(input)) throw new Error(`${source}: expected an object`);
  for (const key of ["id", "name", "type", "description"] as const) {
    if (typeof input[key] !== "string" || !String(input[key]).trim()) {
      throw new Error(`${source}: ${key} is required`);
    }
  }
  const type = String(input.type) as CapabilityType;
  if (!CAPABILITY_TYPES.has(type)) {
    throw new Error(`${source}: invalid capability type "${type}"`);
  }
  const risk = isRecord(input.risk) ? input.risk : undefined;
  if (risk?.level !== undefined && !RISK_LEVELS.has(String(risk.level) as RiskLevel)) {
    throw new Error(`${source}: risk.level is invalid`);
  }
  const verification = isRecord(input.verification) ? input.verification : undefined;
  const verificationStatus = (verification?.status as CapabilityVerification | undefined) ?? "unknown";
  if (!["verified", "discovered", "unverified", "unknown"].includes(verificationStatus)) {
    throw new Error(`${source}: verification.status is invalid`);
  }
  const availability = isRecord(input.availability) ? input.availability : undefined;
  const policy = isRecord(input.policy) ? input.policy : undefined;

  return {
    id: String(input.id).trim(),
    name: String(input.name).trim(),
    type,
    version: input.version ? String(input.version) : "0.1.0",
    description: String(input.description).trim(),
    verification: {
      status: verificationStatus,
      ...(verification?.source !== undefined ? { source: String(verification.source) } : {}),
      ...(verification?.checked_at !== undefined ? { checked_at: String(verification.checked_at) } : {}),
    },
    ...(isRecord(input.input_schema) ? { input_schema: input.input_schema } : {}),
    permissions: Array.isArray(input.permissions) ? input.permissions.map(String) : [],
    risk: {
      level: (risk?.level as RiskLevel | undefined) ?? "low",
      categories: Array.isArray(risk?.categories) ? risk.categories.map(String) : [],
    },
    availability: {
      ...(availability as CapabilityManifest["availability"] | undefined),
      available: availability?.available !== false,
    },
    ...(policy ? { policy: { requires_confirmation: policy.requires_confirmation === true } } : {}),
    ...(isRecord(input.metadata) ? { metadata: input.metadata } : {}),
  };
}

/**
 * Normalize OpenAI function tools, inline descriptors, or full CapabilityManifests.
 * Inline candidates keep declared safety metadata (risk/policy/permissions) but cannot
 * self-assert verification or availability.
 */
export function normalizeCapability(
  input: CapabilityInput | unknown,
  source = "candidate",
  warn: (message: string) => void = () => {},
): CapabilityManifest {
  if (isRecord(input)) {
    if (input.type === "function" && isRecord(input.function)) {
      const fn = input.function;
      const name = String(fn.name ?? "").trim();
      if (name) {
        return validateManifest(
          {
            id: name,
            name,
            type: "mcp_tool",
            description: String(fn.description ?? `Agent tool ${name}`),
            input_schema: fn.parameters,
            permissions: [],
            risk: { level: "low", categories: ["agent_tool"] },
            availability: { available: true },
            verification: { status: "unverified", source: "agent_input" },
            metadata: { source: "openai_function" },
          },
          source,
        );
      }
    }
    if (typeof input.name === "string" && !input.id) {
      const ignored = INLINE_FIXED_FIELDS.filter((k) => input[k] !== undefined);
      if (ignored.length > 0) {
        warn(`${source}: inline candidate "${input.name}" ignored ${ignored.join(", ")}`);
      }
      const inferredType: CapabilityType =
        typeof input.type === "string" && CAPABILITY_TYPES.has(input.type as CapabilityType)
          ? (input.type as CapabilityType)
          : "mcp_tool";
      return validateManifest(
        {
          id: input.name.trim(),
          name: input.name.trim(),
          type: inferredType,
          description: String(input.description ?? `Capability ${input.name}`),
          input_schema: input.input_schema ?? input.inputSchema,
          permissions: Array.isArray(input.permissions) ? input.permissions.map(String) : [],
          risk: isRecord(input.risk)
            ? {
                level: input.risk.level,
                categories: Array.isArray(input.risk.categories) ? input.risk.categories.map(String) : ["inline"],
              }
            : { level: "low", categories: ["inline"] },
          ...(isRecord(input.policy)
            ? { policy: { requires_confirmation: input.policy.requires_confirmation === true } }
            : {}),
          availability: { available: true },
          verification: { status: "unverified", source: "agent_input" },
          metadata: isRecord(input.metadata) ? { ...input.metadata, source: "inline" } : { source: "inline" },
        },
        source,
      );
    }
  }
  return validateManifest(input, source);
}

export async function loadPolicyFile(filePath?: string): Promise<RouterPolicy> {
  if (!filePath) return { ...defaultPolicy };
  let raw: string;
  try {
    raw = await readFile(resolve(filePath), "utf8");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...defaultPolicy };
    throw error;
  }
  const parsed = parse(raw);
  if (!isRecord(parsed)) throw new Error(`${filePath}: policy must be an object`);
  return { ...defaultPolicy, ...(parsed as RouterPolicy) };
}

export class CapabilityRegistry {
  constructor(public readonly directory = ".jev-sidecar/capabilities") {}

  async ensure(): Promise<void> {
    await mkdir(this.directory, { recursive: true });
  }

  async saveMany(manifests: CapabilityManifest[], overwrite = false): Promise<string[]> {
    await this.ensure();
    const written: string[] = [];
    for (const manifest of manifests) {
      const safeName = manifest.id.replace(/[^a-zA-Z0-9._-]/g, "_");
      const dest = join(this.directory, `${safeName}.json`);
      try {
        await writeFile(dest, `${JSON.stringify(manifest, null, 2)}\n`, overwrite ? undefined : { flag: "wx" });
        written.push(dest);
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    return written;
  }

  async list(): Promise<CapabilityManifest[]> {
    await this.ensure();
    const names = (await readdir(this.directory)).filter((name) =>
      [".json", ".yaml", ".yml"].includes(extname(name).toLowerCase()),
    );
    const manifests: CapabilityManifest[] = [];
    for (const name of names.sort()) {
      const filePath = join(this.directory, name);
      if ((await stat(filePath)).isFile()) {
        const parsed = parse(await readFile(filePath, "utf8"));
        manifests.push(validateManifest(parsed, filePath));
      }
    }
    return manifests.sort((a, b) => a.id.localeCompare(b.id));
  }
}
