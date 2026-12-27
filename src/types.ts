// Core domain types for Jev MCP Sidecar (Routing + Planning + Primitives + Verbatim Compaction + Outcomes)

export type CapabilityType = "skill" | "mcp_tool" | "cli" | "model" | "subagent" | "plugin";
export type CapabilityVerification = "verified" | "discovered" | "unverified" | "unknown";
export type RiskLevel = "low" | "medium" | "high" | "critical";
export type DecisionStatus = "selected" | "needs_confirmation" | "no_decision";
export type ProviderKind = "auto" | "typesafe" | "openrouter" | "demo";
export type OutcomeStatus = "started" | "succeeded" | "failed" | "re_ran" | "cancelled";

export interface JsonSchema {
  type?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  [key: string]: unknown;
}

export interface CapabilityManifest {
  id: string;
  name: string;
  type: CapabilityType;
  version?: string;
  description: string;
  verification?: {
    status: CapabilityVerification;
    source?: string;
    checked_at?: string;
  };
  input_schema?: JsonSchema;
  permissions?: string[];
  risk?: {
    level: RiskLevel;
    categories?: string[];
  };
  availability?: {
    available?: boolean;
    reason?: string;
    command?: string;
  };
  policy?: {
    requires_confirmation?: boolean;
  };
  metadata?: Record<string, unknown>;
}

export interface OpenAIFunctionTool {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: JsonSchema;
  };
}

export interface InlineCapabilityInput {
  name: string;
  description?: string;
  type?: CapabilityType;
  input_schema?: JsonSchema;
  inputSchema?: JsonSchema;
  permissions?: string[];
  risk?: { level?: RiskLevel; categories?: string[] };
  policy?: { requires_confirmation?: boolean };
  metadata?: Record<string, unknown>;
}

export type CapabilityInput = CapabilityManifest | OpenAIFunctionTool | InlineCapabilityInput;

export type StateValue = string | Record<string, unknown> | unknown[];

export interface JevChoiceQuestion {
  type?: "choice";
  instructions?: string | Record<string, unknown>;
  criteria?: Record<string, unknown>;
}

export interface JevScoreQuestion {
  type: "score";
  instructions?: string | Record<string, unknown>;
  criteria: unknown[];
}

export interface JevNoulQuestion {
  type: "noul";
  instructions?: string | Record<string, unknown>;
  criteria?: { true?: unknown; false?: unknown };
}

export type JevQuestion = JevChoiceQuestion | JevScoreQuestion | JevNoulQuestion;

export interface JevChoiceAnswer {
  type: "choice";
  choice: string;
  probabilities: Record<string, number>;
  confidence: number;
  [key: string]: unknown;
}

export interface JevScoreAnswer {
  type: "score";
  score: number;
  probabilities?: Record<string, number>;
  confidence?: number;
  legend?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface JevNoulAnswer {
  type: "noul";
  noul: number;
  [key: string]: unknown;
}

export interface JevRawResponse {
  model?: string;
  answers?: Record<string, unknown>;
  usage?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface JevRequestPayload {
  state: StateValue;
  candidates?: CapabilityManifest[];
  model?: string;
  questions?: Record<string, JevQuestion>;
}

export interface JevProvider {
  readonly name: string;
  readonly model?: string;
  decide(request: JevRequestPayload): Promise<JevRawResponse>;
}

export interface RouterPolicy {
  min_confidence?: number;
  single_stage_max_candidates?: number;
  top_k?: number;
  allowed_risk_levels?: RiskLevel[];
  required_permissions?: string[];
  confirmation_risk_levels?: RiskLevel[];
  allow_unavailable_fallback?: boolean;
  require_verified_candidates?: boolean;
}

export interface RouteInput {
  request: string;
  context?: Record<string, unknown>;
  actor?: string;
  actor_permissions?: string[];
  input?: unknown;
  candidates?: CapabilityInput[];
}

export interface RouterCandidate {
  id: string;
  type: CapabilityType;
  name: string;
  jev_probability: number | null;
  jev_confidence: number | null;
  jev_stage: "single" | "coarse" | "final" | null;
  router_rank: number | null;
  router: {
    available: boolean;
    verified: boolean;
    verification_status: CapabilityVerification;
    verification_source: string | null;
    allowed: boolean;
    risk_level: RiskLevel;
    requires_confirmation: boolean;
    filtered: boolean;
    filter_reason: string | null;
  };
}

export interface RouteResult {
  request_id: string;
  decision_id: string;
  mode: "decision_only";
  status: DecisionStatus;
  decision: {
    kind: "choice";
    question: string;
    selected: string | null;
    jev_choice: string | null;
    candidates: RouterCandidate[];
    input?: unknown;
    input_validation?: { valid: boolean; errors: string[] } | null;
  };
  fallback: {
    type: "manual_review" | "provider_error" | "no_safe_candidate" | "low_confidence" | null;
    reason: string | null;
  };
  execution: {
    enabled: false;
    status: "not_started";
  };
  raw_jev: JevRawResponse | null;
  raw_jev_stages?: Array<{ stage: "coarse" | "final"; response: JevRawResponse }>;
  provenance: {
    jev_provider: string;
    candidate_snapshot_hash: string;
    policy_hash: string;
  };
  runtime?: {
    source: "live" | "demo";
    elapsed_ms: number;
  };
  error?: {
    code: string;
    message: string;
  };
}

export type PlanMode = "serial" | "batch" | "decompose";

export interface PlanOptions {
  steps?: number;
  mode?: PlanMode;
  sequence?: "argmax" | "beam";
  diversity_penalty?: number;
  group_by?: "server" | "type";
  thread_context?: boolean;
  state_detail?: "names" | "targets";
  plan_hint?: string[];
}

export interface RoutePlanStep extends RouteResult {
  step: number;
}

export interface RoutePlanResult {
  plan_id: string;
  mode: PlanMode;
  steps: RoutePlanStep[];
  raw_jev: JevRawResponse | null;
  provenance: {
    jev_provider: string;
    candidate_snapshot_hash: string;
    policy_hash: string;
  };
  runtime?: {
    source: "live" | "demo";
    elapsed_ms: number;
  };
}

// --- Verbatim Compaction types ---

export interface CompactToolUse {
  tool_use_id: string;
  tool: string;
  input: Record<string, unknown>;
  text?: string;
  isError?: boolean;
}

export interface CompactToolResult {
  tool_use_id: string;
  text: string;
  isError?: boolean;
}

export interface CompactMessage {
  role: "user" | "assistant";
  text: string;
  toolUses: CompactToolUse[];
  toolResults?: CompactToolResult[];
}

export interface CompactToolCall {
  id: string;
  tool_use_id: string;
  tool: string;
  input: Record<string, unknown>;
  callIndex: number;
  resultIndex: number;
  resultChars: number;
  resultPreview: string;
  isError: boolean;
  pinned: boolean;
}

export interface CompactCallDecision {
  id: string;
  tool: string;
  keepCall: number;
  keepResult: number;
  action: "keep" | "drop_result" | "drop_call";
  reason: "pinned" | "kept" | "result_dropped" | "call_dropped";
}

export interface CompactOptions {
  goal?: string;
  keepThreshold?: number;
  preserveRecentMessages?: number;
  maxStateTokens?: number;
  maxRequestTokens?: number;
  truncateHeadChars?: number;
  previewChars?: number;
  maxConcurrency?: number;
}

export interface CompactResult {
  compaction_id: string;
  messages: CompactMessage[];
  decisions: CompactCallDecision[];
  stats: {
    messagesBefore: number;
    messagesAfter: number;
    charsBefore: number;
    charsAfter: number;
    reductionRatio: number;
    calls: number;
    kept: number;
    resultsDropped: number;
    callsDropped: number;
    pinned: number;
    stateTokens: number;
    stateStage: string;
    requests: number;
    ms: number;
    provider: string;
  };
}

// --- Execution Outcome Feedback ---

export interface OutcomeRecord {
  outcome_id: string;
  target_id: string;
  target_kind: "decision" | "plan" | "compaction";
  status: OutcomeStatus;
  selected_capability?: string;
  notes?: string;
  recorded_at: string;
}
