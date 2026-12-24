import type { ResourceScheduler } from "../resources.ts";
import { roles, type Role } from "./roles.ts";

type Runner<Request, Result> = (request: Request) => Promise<Result>;

// One binding per run. Acquire per attempt, never for approval, sleep or merge IO.
export class RunExecution {
  private readonly runId: string;
  private readonly resources: Pick<ResourceScheduler,"run">;

  constructor(runId: string, resources: Pick<ResourceScheduler,"run">) {
    this.runId = runId;
    this.resources = resources;
  }

  bind<Request extends { signal?: AbortSignal }, Result>(role: Role, run: Runner<Request,Result>): Runner<Request,Result> {
    const {pool} = roles[role];
    return request => this.resources.run(pool,this.runId,request.signal,()=>run(request));
  }
}
