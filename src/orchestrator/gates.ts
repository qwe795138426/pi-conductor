import type { ApprovalGateDecision, ApprovalGateHook, ApprovalGateRequest } from "../goal/types.ts";
import type { ConductorConfig, GatesConfig, MaybePromise } from "../types.ts";

export interface GateRequest extends ApprovalGateRequest {
  id: string;
  kind: string;
  createdAt: string;
}

export interface GateDecision extends ApprovalGateDecision {
  requestId: string;
  runId?: string;
  kind: string;
  approved: boolean;
  decidedAt: string;
}

export type GateApprover = (
  request: GateRequest,
) => MaybePromise<boolean | Partial<GateDecision> | ApprovalGateDecision | void>;

export interface ApprovalGateManagerOptions {
  requireBeforeExecution?: boolean;
  requireBeforeMerge?: boolean;
  requiredKinds?: string[];
  autoApprove?: boolean;
  approver?: GateApprover;
  now?: () => Date;
  onDecision?: (decision: GateDecision) => void;
}

export class ApprovalGateManager {
  private requireBeforeExecution = false;
  private requireBeforeMerge = false;
  private requiredKinds = new Set<string>();
  private autoApprove = false;
  private approver?: GateApprover;
  private readonly now: () => Date;
  private readonly onDecision?: (decision: GateDecision) => void;
  private readonly decisions: GateDecision[] = [];
  private seq = 0;

  constructor(options: ApprovalGateManagerOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.onDecision = options.onDecision;
    this.approver = options.approver;
    this.applyConfig({
      beforeExecution: options.requireBeforeExecution ?? false,
      beforeMerge: options.requireBeforeMerge ?? false,
      requiredKinds: options.requiredKinds ?? [],
      autoApprove: options.autoApprove ?? false,
    });
  }

  applyConfig(config: GatesConfig): void {
    this.requireBeforeExecution = config.beforeExecution === true;
    this.requireBeforeMerge = config.beforeMerge === true;
    this.requiredKinds = new Set((config.requiredKinds ?? []).map((kind) => kind.trim()).filter(Boolean));
    this.autoApprove = config.autoApprove === true;
  }

  setApprover(approver: GateApprover | undefined): void {
    this.approver = approver;
  }

  requires(kind: string): boolean {
    if (this.requiredKinds.has(kind)) return true;
    if (kind === "before_execution" && this.requireBeforeExecution) return true;
    if (kind === "before_merge" && this.requireBeforeMerge) return true;
    return false;
  }

  requiredKindsList(): string[] {
    const kinds = new Set(this.requiredKinds);
    if (this.requireBeforeExecution) kinds.add("before_execution");
    if (this.requireBeforeMerge) kinds.add("before_merge");
    return [...kinds];
  }

  cursor(){return this.seq;}

  history(after=0): GateDecision[] {
    return this.decisions.filter(d=>Number(d.requestId.slice(5))>after).map((decision) => ({ ...decision }));
  }

  clearHistory(): void {
    this.decisions.length = 0;
  }

  async request(input: ApprovalGateRequest): Promise<GateDecision> {
    const kind = input.kind;
    const request: GateRequest = {
      ...input,
      kind,
      id: `gate-${++this.seq}`,
      createdAt: this.now().toISOString(),
    };
    if (!this.requires(kind)) {
      return {
        requestId: request.id,
        runId: request.runId,
        kind,
        approved: true,
        approver: "policy:not-required",
        decidedAt: request.createdAt,
      };
    }
    let approved = false;
    let reason: string | undefined;
    let approver = "unconfigured";
    if (this.autoApprove) {
      approved = true;
      approver = "config:autoApprove";
    } else if (!this.approver) {
      approved = false;
      approver = "unconfigured";
      reason = `approval gate ${kind} is required but no approver is configured`;
    } else {
      try {
        const result = await Promise.resolve(this.approver(request));
        approver = "approver";
        if (typeof result === "boolean") {
          approved = result;
        } else if (result && typeof result === "object") {
          approved = result.approved === true;
          reason = result.reason;
          if (result.approver) approver = result.approver;
        } else {
          approved = false;
          reason = "approver returned no decision";
        }
      } catch (error) {
        approved = false;
        reason = error instanceof Error ? error.message : String(error);
        approver = "approver:error";
      }
    }
    if (request.signal?.aborted) {
      approved = false;
      approver = "interrupted";
      reason = "Approval expired or cancelled";
    }
    const decision: GateDecision = {
      requestId: request.id,
      runId: request.runId,
      kind,
      approved,
      reason,
      approver,
      decidedAt: this.now().toISOString(),
    };
    this.decisions.push(decision);
    this.onDecision?.(decision);
    return decision;
  }

  hook(): ApprovalGateHook {
    return (request) => this.request(request);
  }
}

export function createGateManagerFromConfig(
  config: ConductorConfig,
  options: Omit<ApprovalGateManagerOptions, "requireBeforeExecution" | "requireBeforeMerge" | "requiredKinds" | "autoApprove"> = {},
): ApprovalGateManager {
  const gates = config.orchestrator?.gates;
  return new ApprovalGateManager({
    ...options,
    requireBeforeExecution: gates?.beforeExecution ?? false,
    requireBeforeMerge: gates?.beforeMerge ?? false,
    requiredKinds: gates?.requiredKinds ?? [],
    autoApprove: gates?.autoApprove ?? false,
  });
}
