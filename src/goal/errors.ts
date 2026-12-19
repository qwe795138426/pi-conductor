export class GoalRunnerError extends Error {
  readonly role: string;
  readonly cause?: unknown;

  constructor(role: string, message: string, cause?: unknown) {
    super(`${role} runner failed: ${message}`);
    this.name = "GoalRunnerError";
    this.role = role;
    this.cause = cause;
  }
}

export class GoalControlStop extends Error {
  readonly kind: "paused" | "cancelled" | "timeout" | "budget_exhausted" | "unmet";
  readonly reason: string;

  constructor(kind: GoalControlStop["kind"], reason: string) {
    super(reason);
    this.name = "GoalControlStop";
    this.kind = kind;
    this.reason = reason;
  }
}
