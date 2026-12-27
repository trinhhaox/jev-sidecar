import { defaultPolicy } from "./manifest.js";
import { getChoiceAnswer, JevProviderError } from "./provider.js";
import type {
  CapabilityManifest,
  JevChoiceAnswer,
  JevProvider,
  JevRawResponse,
  PlanMode,
  PlanOptions,
  RiskLevel,
  RouteInput,
  RoutePlanResult,
  RoutePlanStep,
  RouteResult,
  RouterCandidate,
  RouterPolicy,
  StateValue,
} from "./types.js";
import { clamp, compactError, makeId, sha256, validateJsonInput } from "./utils.js";

export const MAX_PLAN_STEPS = 10;
export const DEFAULT_DIVERSITY_PENALTY = 1.0;

interface DecidedAnswer {
  answer: JevChoiceAnswer;
  probabilityById: Map<string, number>;
  confidenceById: Map<string, number>;
  stageById: Map<string, "single" | "coarse" | "final">;
  raw_jev: JevRawResponse | null;
  raw_jev_stages?: RouteResult["raw_jev_stages"];
}

/**
 * Policy-aware router with 2-stage Top-K routing, multi-step planning,
 * and policy-filtered beam sequence search (fixes JevRouter's unfiltered beam issue).
 */
export class JevSidecarRouter {
  constructor(
    private readonly provider: JevProvider,
    private readonly policy: RouterPolicy = defaultPolicy,
  ) {}

  async route(input: RouteInput, candidates: CapabilityManifest[]): Promise<RouteResult> {
    const started = performance.now();
    const ordered = sortCandidates(candidates);
    const base = this.baseResult(ordered);

    if (ordered.length === 0) return this.withRuntime(emptyCandidateResult(base), started);

    let decided: DecidedAnswer;
    try {
      decided = await this.decideWithStages(renderState(input), ordered);
    } catch (error) {
      return this.withRuntime(this.errorResult(base, input, error, ordered), started);
    }
    return this.withRuntime(this.finalize(base, input, ordered, decided), started);
  }

  async plan(
    input: RouteInput,
    candidates: CapabilityManifest[],
    options: PlanOptions = {},
  ): Promise<RoutePlanResult> {
    const started = performance.now();
    const steps = options.steps ?? 3;
    const mode: PlanMode = options.mode ?? "serial";
    if (!Number.isInteger(steps) || steps < 1 || steps > MAX_PLAN_STEPS) {
      throw new Error(`plan steps must be an integer between 1 and ${MAX_PLAN_STEPS}, got ${steps}`);
    }
    if (options.group_by && mode === "batch") {
      throw new Error("group_by hierarchical routing is not supported in batch mode; use serial or decompose");
    }

    const ordered = sortCandidates(candidates);
    const provenance = {
      jev_provider: this.provider.name,
      candidate_snapshot_hash: sha256(ordered),
      policy_hash: sha256(this.policy),
    };

    if (ordered.length === 0) {
      return {
        plan_id: makeId("plan"),
        mode,
        steps: Array.from({ length: steps }, (_, i) => ({
          step: i + 1,
          ...emptyCandidateResult(this.baseResult(ordered)),
        })),
        raw_jev: null,
        provenance,
        runtime: this.runtimeMeta(started),
      };
    }

    const outcome =
      mode === "decompose"
        ? await this.planDecomposed(input, ordered, options)
        : mode === "batch"
          ? await this.planBatch(input, ordered, steps, options)
          : await this.planSerial(input, ordered, steps, options);

    return {
      plan_id: makeId("plan"),
      mode,
      steps: outcome.steps,
      raw_jev: outcome.raw,
      provenance,
      runtime: this.runtimeMeta(started),
    };
  }

  private async planBatch(
    input: RouteInput,
    ordered: CapabilityManifest[],
    steps: number,
    options: PlanOptions,
  ): Promise<{ steps: RoutePlanStep[]; raw: JevRawResponse | null }> {
    const maxSingle = Math.max(1, this.policy.single_stage_max_candidates ?? 32);
    if (ordered.length > maxSingle) {
      throw new Error(`batch mode supports at most ${maxSingle} candidates, got ${ordered.length}; use serial mode`);
    }

    const questions = Object.fromEntries(
      Array.from({ length: steps }, (_, i) => [
        `step${i + 1}`,
        {
          instructions: `Which single capability should be called at step ${i + 1} when handling this request? Choose only from the supplied options.`,
        },
      ]),
    );

    let raw: JevRawResponse;
    try {
      raw = await this.provider.decide({ state: renderState(input), candidates: ordered, questions });
    } catch (error) {
      return {
        steps: Array.from({ length: steps }, (_, i) => ({
          step: i + 1,
          ...this.errorResult(this.baseResult(ordered), input, error, ordered),
        })),
        raw: null,
      };
    }

    // Filter policy-eligible candidate IDs BEFORE beam search so beam slots are never wasted on blocked tools
    const allowedIds = ordered
      .filter((c) => !candidateView(c, null, null, null, null, input.actor_permissions, this.policy).router.filtered)
      .map((c) => c.id);

    let beamChoiceByStep: string[] | null = null;
    if (options.sequence === "beam" && allowedIds.length > 0) {
      const answers: JevChoiceAnswer[] = [];
      for (let step = 1; step <= steps; step++) {
        answers.push(getChoiceAnswer(raw, `step${step}`));
      }
      beamChoiceByStep = beamSelectSequence(
        answers,
        allowedIds,
        options.diversity_penalty ?? DEFAULT_DIVERSITY_PENALTY,
      );
    }

    const stepResults: RoutePlanStep[] = [];
    for (let step = 1; step <= steps; step++) {
      const base = this.baseResult(ordered);
      try {
        const answer = getChoiceAnswer(raw, `step${step}`);
        const question = `Which single capability should be called at step ${step} when handling this request?`;
        const result = this.finalize(base, input, ordered, singleStageDecision(answer, ordered, null), question);
        const beamChoice = beamChoiceByStep?.[step - 1];
        if (beamChoice && beamChoice !== result.decision.selected && result.decision.selected !== null) {
          const cand = result.decision.candidates.find((c) => c.id === beamChoice);
          const manifest = ordered.find((c) => c.id === beamChoice);
          const inputErrors =
            manifest && input.input !== undefined ? validateJsonInput(input.input, manifest.input_schema) : [];
          if (cand && !cand.router.filtered && inputErrors.length === 0) {
            result.decision.selected = beamChoice;
            result.status = cand.router.requires_confirmation ? "needs_confirmation" : "selected";
            result.fallback = {
              type: "manual_review",
              reason: `policy-filtered beam selected ${beamChoice} over jev_choice ${result.decision.jev_choice}`,
            };
          }
        }
        stepResults.push({ step, ...result });
      } catch (error) {
        stepResults.push({ step, ...this.errorResult(base, input, error, ordered) });
      }
    }
    return { steps: stepResults, raw };
  }

  private async planSerial(
    input: RouteInput,
    ordered: CapabilityManifest[],
    steps: number,
    options: PlanOptions,
  ): Promise<{ steps: RoutePlanStep[]; raw: null }> {
    const completed: string[] = [];
    const stepResults: RoutePlanStep[] = [];
    const targetsLine =
      options.state_detail === "targets"
        ? `\n\nTargets mentioned in the request: ${extractTargets(input.request).join(", ") || "(none)"}.`
        : "";
    const hintLine = options.plan_hint?.length
      ? `\n\nPlan sketch:\n${options.plan_hint.map((g, i) => `${i + 1}. ${g}`).join("\n")}`
      : "";

    for (let step = 1; step <= steps; step++) {
      const request = completed.length
        ? `${input.request}${targetsLine}${hintLine}\n\nCapabilities already routed in previous steps: ${completed.join(", ")}.`
        : `${input.request}${targetsLine}${hintLine}`;
      const stepInput = { ...input, request };
      const instr = `Which single capability should be called at step ${step} when handling this request? Choose only from the supplied options.`;
      const result = options.group_by
        ? await this.routeHierarchical(stepInput, ordered, options.group_by, step)
        : await this.routeWithInstructions(stepInput, ordered, instr);
      const reranked = this.rerankWithDiversity(result, completed, options.diversity_penalty, ordered, input.input);
      stepResults.push({ step, ...reranked });
      if (reranked.decision.selected) completed.push(reranked.decision.selected);
    }
    return { steps: stepResults, raw: null };
  }

  private async planDecomposed(
    input: RouteInput,
    ordered: CapabilityManifest[],
    options: PlanOptions,
  ): Promise<{ steps: RoutePlanStep[]; raw: null }> {
    let goals = ruleDecompose(input.request);
    if (goals.length > MAX_PLAN_STEPS) {
      goals = [...goals.slice(0, MAX_PLAN_STEPS - 1), goals.slice(MAX_PLAN_STEPS - 1).join(" ")];
    }
    const completed: string[] = [];
    const stepResults: RoutePlanStep[] = [];
    for (const [index, goal] of goals.entries()) {
      const step = index + 1;
      let request = goal;
      if (options.thread_context) {
        request = `${input.request}\n\nSub-goal ${step} of ${goals.length}: ${goal}`;
        if (completed.length) request += `\n\nPreviously routed: ${completed.join(", ")}.`;
      }
      const stepInput = { ...input, request };
      const result = options.group_by
        ? await this.routeHierarchical(stepInput, ordered, options.group_by, step)
        : await this.route(stepInput, ordered);
      const reranked = this.rerankWithDiversity(result, completed, options.diversity_penalty, ordered, input.input);
      stepResults.push({ step, ...reranked });
      if (reranked.decision.selected) completed.push(reranked.decision.selected);
    }
    return { steps: stepResults, raw: null };
  }

  private async routeWithInstructions(
    input: RouteInput,
    ordered: CapabilityManifest[],
    instructions: string,
  ): Promise<RouteResult> {
    const base = this.baseResult(ordered);
    try {
      const decided = await this.decideWithStages(renderState(input), ordered, instructions);
      return this.finalize(base, input, ordered, decided, instructions);
    } catch (error) {
      return this.errorResult(base, input, error, ordered);
    }
  }

  private async routeHierarchical(
    input: RouteInput,
    ordered: CapabilityManifest[],
    groupBy: "server" | "type",
    step?: number,
  ): Promise<RouteResult> {
    const base = this.baseResult(ordered);
    const state = renderState(input);
    const groups = new Map<string, CapabilityManifest[]>();
    for (const candidate of ordered) {
      const group =
        groupBy === "type"
          ? candidate.type
          : String(candidate.metadata?.group ?? candidate.metadata?.server ?? candidate.type);
      groups.set(group, [...(groups.get(group) ?? []), candidate]);
    }
    try {
      const groupCandidates: CapabilityManifest[] = [...groups.entries()].map(([group, members]) => ({
        id: group,
        name: group,
        type: "mcp_tool",
        description: `${group} (${members.length} capabilities): ${members
          .map((m) => m.name)
          .join(", ")
          .slice(0, 400)}`,
      }));
      const coarseRaw = await this.provider.decide({
        state,
        candidates: groupCandidates,
        questions: {
          tool: {
            instructions:
              step === undefined
                ? "Which capability group should handle this request?"
                : `Which capability group should handle step ${step} of this request?`,
          },
        },
      });
      const coarseAnswer = getChoiceAnswer(coarseRaw);
      const members = groups.get(coarseAnswer.choice) ?? ordered;
      const finalRaw = await this.provider.decide({ state, candidates: members });
      const finalAnswer = getChoiceAnswer(finalRaw);
      const memberIds = new Set(members.map((m) => m.id));
      const decided: DecidedAnswer = {
        answer: finalAnswer,
        probabilityById: new Map(
          ordered.map((c) => [c.id, memberIds.has(c.id) ? (finalAnswer.probabilities[c.id] ?? 0) : 0]),
        ),
        confidenceById: new Map(
          ordered.map((c) => [c.id, memberIds.has(c.id) ? finalAnswer.confidence : coarseAnswer.confidence]),
        ),
        stageById: new Map(ordered.map((c) => [c.id, memberIds.has(c.id) ? "final" : "coarse"])),
        raw_jev: finalRaw,
        raw_jev_stages: [
          { stage: "coarse", response: coarseRaw },
          { stage: "final", response: finalRaw },
        ],
      };
      return this.finalize(base, input, ordered, decided);
    } catch (error) {
      return this.errorResult(base, input, error, ordered);
    }
  }

  private rerankWithDiversity(
    result: RouteResult,
    completed: string[],
    lambda: number | undefined,
    ordered: CapabilityManifest[],
    input: unknown,
  ): RouteResult {
    if (!lambda || lambda <= 0 || result.decision.selected === null) return result;
    let best: { id: string; score: number } | null = null;
    for (const candidate of result.decision.candidates) {
      if (candidate.jev_probability === null || candidate.router.filtered) continue;
      const repeats = completed.filter((t) => t === candidate.id).length;
      const score = Math.log(Math.max(candidate.jev_probability, 1e-9)) - lambda * repeats;
      if (!best || score > best.score || (score === best.score && candidate.id < best.id)) {
        best = { id: candidate.id, score };
      }
    }
    if (!best || best.id === result.decision.selected) return result;
    const winner = result.decision.candidates.find((c) => c.id === best.id);
    const manifest = ordered.find((c) => c.id === best.id);
    if (!winner) return result;
    if (input !== undefined && validateJsonInput(input, manifest?.input_schema).length > 0) return result;
    result.decision.selected = best.id;
    result.status = winner.router.requires_confirmation ? "needs_confirmation" : "selected";
    result.fallback = {
      type: "manual_review",
      reason: `diversity re-rank selected ${best.id} over ${result.decision.jev_choice} (penalty ${lambda})`,
    };
    return result;
  }

  private async decideWithStages(
    state: StateValue,
    ordered: CapabilityManifest[],
    instructions?: string,
  ): Promise<DecidedAnswer> {
    const questions = instructions === undefined ? undefined : { tool: { instructions } };
    const coarseRaw = await this.provider.decide({ state, candidates: ordered, ...(questions ? { questions } : {}) });
    const coarseAnswer = getChoiceAnswer(coarseRaw);
    const maxSingle = Math.max(1, this.policy.single_stage_max_candidates ?? 32);
    if (ordered.length <= maxSingle) {
      return singleStageDecision(coarseAnswer, ordered, coarseRaw);
    }

    const topK = Math.min(ordered.length, Math.max(1, this.policy.top_k ?? 8));
    const coarseTop = [...ordered]
      .sort((a, b) => (coarseAnswer.probabilities[b.id] ?? -1) - (coarseAnswer.probabilities[a.id] ?? -1) || a.id.localeCompare(b.id))
      .slice(0, topK);

    const coarse = singleStageDecision(coarseAnswer, ordered, coarseRaw);
    const finalRaw = await this.provider.decide({ state, candidates: coarseTop, ...(questions ? { questions } : {}) });
    const finalAnswer = getChoiceAnswer(finalRaw);
    const final_ = singleStageDecision(finalAnswer, coarseTop, finalRaw);

    return {
      answer: finalAnswer,
      probabilityById: new Map([...coarse.probabilityById, ...final_.probabilityById]),
      confidenceById: new Map([...coarse.confidenceById, ...final_.confidenceById]),
      stageById: new Map([
        ...[...coarse.stageById.keys()].map((id): [string, "coarse"] => [id, "coarse"]),
        ...[...final_.stageById.keys()].map((id): [string, "final"] => [id, "final"]),
      ]),
      raw_jev: finalRaw,
      raw_jev_stages: [
        { stage: "coarse", response: coarseRaw },
        { stage: "final", response: finalRaw },
      ],
    };
  }

  private finalize(
    base: ReturnType<JevSidecarRouter["baseResult"]>,
    input: RouteInput,
    ordered: CapabilityManifest[],
    decided: DecidedAnswer,
    question = "Which single capability should handle this request?",
  ): RouteResult {
    const { answer, probabilityById, confidenceById, stageById } = decided;
    try {
      if (!ordered.some((c) => c.id === answer.choice)) {
        throw new JevProviderError("jev_malformed_response", `Jev selected unknown capability ${answer.choice}`);
      }
      const missing = ordered.filter((c) => !probabilityById.has(c.id));
      if (missing.length > 0) {
        throw new JevProviderError(
          "jev_malformed_response",
          `Jev omitted probabilities for ${missing.map((c) => c.id).join(", ")}`,
        );
      }

      const allCandidates = ordered.map((c) =>
        candidateView(
          c,
          probabilityById.get(c.id) ?? null,
          confidenceById.get(c.id) ?? answer.confidence,
          stageById.get(c.id) ?? null,
          null,
          input.actor_permissions,
          this.policy,
        ),
      );
      const ranked = [...allCandidates].sort(
        (a, b) => (b.jev_probability ?? -1) - (a.jev_probability ?? -1) || a.id.localeCompare(b.id),
      );
      const rankById = new Map(ranked.map((c, idx) => [c.id, idx + 1]));
      for (const c of allCandidates) c.router_rank = rankById.get(c.id) ?? null;

      const safe = ranked.filter((c) => !c.router.filtered);
      const topSafe = safe[0] ?? null;
      const threshold = topSafe ? clamp(this.policy.min_confidence ?? 0.55) : 1;

      let selected: RouterCandidate | null = topSafe;
      let status: RouteResult["status"] = selected?.router.requires_confirmation ? "needs_confirmation" : "selected";
      let fallback: RouteResult["fallback"] = { type: null, reason: null };

      if (!selected) {
        status = "no_decision";
        fallback = { type: "no_safe_candidate", reason: "All candidates were filtered by policy or permissions" };
      } else if (answer.confidence < threshold) {
        selected = null;
        status = "no_decision";
        fallback = {
          type: "low_confidence",
          reason: `Jev confidence ${answer.confidence.toFixed(3)} is below ${threshold.toFixed(3)}`,
        };
      } else if (answer.choice !== topSafe?.id) {
        fallback = {
          type: "manual_review",
          reason: `Jev selected ${answer.choice} (filtered); router fell back to highest-probability safe candidate ${topSafe?.id}`,
        };
      }

      const selectedManifest = selected ? ordered.find((c) => c.id === selected?.id) : undefined;
      const inputErrors =
        selectedManifest && input.input !== undefined
          ? validateJsonInput(input.input, selectedManifest.input_schema)
          : [];
      const inputValidation = input.input === undefined ? null : { valid: inputErrors.length === 0, errors: inputErrors };
      if (inputValidation && !inputValidation.valid && selected) {
        // Fixed bug from JevRouter: report selected.id (not answer.choice) when fallback occurred
        const targetId = selected.id;
        selected = null;
        status = "no_decision";
        fallback = {
          type: "manual_review",
          reason: `Input does not satisfy ${targetId} schema: ${inputErrors.join("; ")}`,
        };
      }

      return {
        ...base,
        status,
        decision: {
          kind: "choice",
          question,
          selected: selected?.id ?? null,
          jev_choice: answer.choice,
          candidates: allCandidates,
          ...(input.input !== undefined ? { input: input.input, input_validation: inputValidation } : {}),
        },
        fallback,
        raw_jev: decided.raw_jev,
        ...(decided.raw_jev_stages ? { raw_jev_stages: decided.raw_jev_stages } : {}),
      };
    } catch (error) {
      const providerError =
        error instanceof JevProviderError ? error : new JevProviderError("jev_malformed_response", compactError(error));
      return {
        ...base,
        status: "no_decision",
        decision: {
          kind: "choice",
          question,
          selected: null,
          jev_choice: null,
          candidates: ordered.map((c) => candidateView(c, null, null, null, null, input.actor_permissions, this.policy)),
        },
        fallback: { type: "provider_error", reason: providerError.message },
        raw_jev: decided.raw_jev,
        ...(decided.raw_jev_stages ? { raw_jev_stages: decided.raw_jev_stages } : {}),
        error: { code: providerError.code, message: providerError.message },
      };
    }
  }

  private baseResult(ordered: CapabilityManifest[]) {
    return {
      request_id: makeId("req"),
      decision_id: makeId("dec"),
      mode: "decision_only" as const,
      execution: { enabled: false as const, status: "not_started" as const },
      provenance: {
        jev_provider: this.provider.name,
        candidate_snapshot_hash: sha256(ordered),
        policy_hash: sha256(this.policy),
      },
    };
  }

  private errorResult(
    base: ReturnType<JevSidecarRouter["baseResult"]>,
    input: RouteInput,
    error: unknown,
    ordered: CapabilityManifest[],
  ): RouteResult {
    const providerError =
      error instanceof JevProviderError ? error : new JevProviderError("jev_http_error", compactError(error));
    return {
      ...base,
      status: "no_decision",
      decision: {
        kind: "choice",
        question: "Which single capability should handle this request?",
        selected: null,
        jev_choice: null,
        candidates: ordered.map((c) => candidateView(c, null, null, null, null, input.actor_permissions, this.policy)),
      },
      fallback: { type: "provider_error", reason: providerError.message },
      raw_jev: null,
      error: { code: providerError.code, message: providerError.message },
    };
  }

  private runtimeMeta(started: number): { source: "live" | "demo"; elapsed_ms: number } {
    return {
      source: this.provider.name === "jev-sidecar-demo" ? "demo" : "live",
      elapsed_ms: Math.round(performance.now() - started),
    };
  }

  private withRuntime(result: RouteResult, started: number): RouteResult {
    return { ...result, runtime: this.runtimeMeta(started) };
  }
}

export function beamSelectSequence(
  stepAnswers: JevChoiceAnswer[],
  candidateIds: string[],
  lambda: number,
  beamWidth = 64,
): string[] {
  let beams: Array<{ seq: string[]; score: number }> = [{ seq: [], score: 0 }];
  for (const answer of stepAnswers) {
    const expanded: Array<{ seq: string[]; score: number }> = [];
    for (const beam of beams) {
      for (const id of candidateIds) {
        const p = answer.probabilities[id] ?? 0;
        const repeats = beam.seq.filter((t) => t === id).length;
        expanded.push({
          seq: [...beam.seq, id],
          score: beam.score + Math.log(Math.max(p, 1e-9)) - lambda * repeats,
        });
      }
    }
    expanded.sort((a, b) => b.score - a.score);
    beams = expanded.slice(0, beamWidth);
  }
  return beams[0]?.seq ?? stepAnswers.map((a) => a.choice);
}

// Supports English, Chinese, and Vietnamese discourse markers
const ORDER_MARKERS =
  /^(?:first|firstly|step\s+\d+|then|next|after\s+(?:that|this|wards?)|second(?:ly)?|third(?:ly)?|finally|lastly|đầu\s+tiên|trước\s+tiên|bước\s+\d+|sau\s+đó|tiếp\s+theo|cuối\s+cùng|首先|第一|第二|第三|然后|接下来|最后)[,:：、\s]+/i;

export function ruleDecompose(request: string): string[] {
  const lines = request
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const bulleted = lines.filter((l) => /^(?:[-*•]|\d+[.)、])\s+\S/.test(l));
  let goals: string[];
  if (bulleted.length >= 2 && bulleted.length >= lines.length / 2) {
    goals = bulleted.map((l) => l.replace(/^(?:[-*•]|\d+[.)、])\s+/, "").trim());
  } else {
    const sentences = request
      .replace(/\r?\n/g, " ")
      .split(/(?<=[.。!?？;；])\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    goals = [];
    let current = "";
    for (const sentence of sentences) {
      if (ORDER_MARKERS.test(sentence) && current) {
        goals.push(current.trim());
        current = sentence.replace(ORDER_MARKERS, "");
      } else {
        current = current ? `${current} ${sentence}` : sentence.replace(ORDER_MARKERS, "");
      }
    }
    if (current.trim()) goals.push(current.trim());
  }
  goals = goals.filter(Boolean);
  return goals.length >= 2 ? goals : [request];
}

function extractTargets(request: string, max = 20): string[] {
  const patterns = [
    /`([^`]+)`/g,
    /[\w./-]+\.(?:pdf|xlsx|docx|csv|md|txt|json|jsonl|html?|xml|ya?ml|ts|tsx|js|py|go|rs)\b/gi,
    /https?:\/\/[^\s)>\]"']+/g,
    /\b\d{3,}\b/g,
  ];
  const found = new Set<string>();
  for (const pattern of patterns) {
    for (const match of request.matchAll(pattern)) {
      const val = (match[1] ?? match[0]).trim().replace(/[.,;:]+$/, "");
      if (val && val.length <= 120) found.add(val);
      if (found.size >= max) return [...found];
    }
  }
  return [...found];
}

function sortCandidates(candidates: CapabilityManifest[]): CapabilityManifest[] {
  return [...candidates].sort((a, b) => a.id.localeCompare(b.id));
}

function emptyCandidateResult(base: ReturnType<JevSidecarRouter["baseResult"]>): RouteResult {
  return {
    ...base,
    status: "no_decision",
    decision: {
      kind: "choice",
      question: "Which single capability should handle this request?",
      selected: null,
      jev_choice: null,
      candidates: [],
    },
    fallback: { type: "no_safe_candidate", reason: "No capability candidates were supplied" },
    raw_jev: null,
  };
}

function singleStageDecision(
  answer: JevChoiceAnswer,
  covered: CapabilityManifest[],
  raw: JevRawResponse | null,
): DecidedAnswer {
  return {
    answer,
    probabilityById: new Map(
      covered
        .filter((c) => Object.prototype.hasOwnProperty.call(answer.probabilities, c.id))
        .map((c) => [c.id, answer.probabilities[c.id]!]),
    ),
    confidenceById: new Map(
      covered
        .filter((c) => Object.prototype.hasOwnProperty.call(answer.probabilities, c.id))
        .map((c) => [c.id, answer.confidence]),
    ),
    stageById: new Map(covered.map((c) => [c.id, "single"])),
    raw_jev: raw,
  };
}

function candidateView(
  candidate: CapabilityManifest,
  probability: number | null,
  confidence: number | null,
  stage: RouterCandidate["jev_stage"],
  routerRank: number | null,
  actorPermissions: string[] | undefined,
  policy: RouterPolicy,
): RouterCandidate {
  const riskLevel: RiskLevel = candidate.risk?.level ?? "low";
  const available = candidate.availability?.available !== false;
  const verificationStatus = candidate.verification?.status ?? "unknown";
  const verified = verificationStatus === "verified";
  const required = new Set(policy.required_permissions ?? []);
  const permissions = new Set(candidate.permissions ?? []);
  const missingPolicy = [...required].filter((p) => !permissions.has(p));
  const missingActor =
    actorPermissions === undefined
      ? []
      : [...permissions].filter((p) => !new Set(actorPermissions).has(p));
  const allowedRisk = (policy.allowed_risk_levels ?? defaultPolicy.allowed_risk_levels ?? []).includes(riskLevel);

  const reasons: string[] = [];
  if (!available && !policy.allow_unavailable_fallback) {
    reasons.push(candidate.availability?.reason ?? "capability_unavailable");
  }
  if (missingPolicy.length > 0) reasons.push(`manifest_missing_permissions:${missingPolicy.join(",")}`);
  if (missingActor.length > 0) reasons.push(`actor_missing_permissions:${missingActor.join(",")}`);
  if (!allowedRisk) reasons.push(`risk_not_allowed:${riskLevel}`);
  if (policy.require_verified_candidates && !verified) reasons.push(`capability_not_verified:${verificationStatus}`);

  const requiresConfirmation = Boolean(
    candidate.policy?.requires_confirmation || (policy.confirmation_risk_levels ?? []).includes(riskLevel),
  );

  return {
    id: candidate.id,
    type: candidate.type,
    name: candidate.name,
    jev_probability: probability,
    jev_confidence: confidence,
    jev_stage: stage,
    router_rank: routerRank,
    router: {
      available,
      verified,
      verification_status: verificationStatus,
      verification_source: candidate.verification?.source ?? null,
      allowed: reasons.length === 0,
      risk_level: riskLevel,
      requires_confirmation: requiresConfirmation,
      filtered: reasons.length > 0,
      filter_reason: reasons.length > 0 ? reasons.join(";") : null,
    },
  };
}

function renderState(input: RouteInput): StateValue {
  const hasContext = Boolean(input.context && Object.keys(input.context).length > 0);
  if (!input.actor && !hasContext) return input.request;
  const state: Record<string, unknown> = { request: input.request };
  if (input.actor) state.actor = input.actor;
  if (hasContext) state.context = input.context;
  return state;
}
