# Pi Conductor

A workspace panel for live pi-conductor Goal and Team runs. Open **Conductor · 运行看板** from Command Center. It shows the dependency graph, current task stages, unanswered request IDs, role and provider capacity, and model cooldowns. You can pause, resume a live run, steer, reply to a request, or confirm cancellation.

The **查看最近运行** button explicitly fetches up to 24 recent runs recorded by the matching development version of Pi Conductor. It shows task counts, status, duration, turns and reported tokens per invocation, not account billing. It never reads project checkpoint files, retries a task or grants approvals. Records are stored separately under `<agentDir>/.pi-conductor-history` when the dashboard is active. Set `PI_CONDUCTOR_HISTORY=0` in Pi to disable new records. No historical runs are imported. Missing or contended telemetry may leave gaps.

The daemon resolves the workspace directory from its own SDK. The server subscribes to bounded, per-workspace live records, and sends commands over the same local control transport as Pi, pinned to the current run instance. It cannot resume disk checkpoints or grant approvals.

Requires Paseo 0.22.4 or newer and pi-conductor 0.8.0 or newer on the same machine and user account. Both processes must use the same Pi agent directory. The panel is scoped to the exact checkout, not its children. Pi emits the records in Paseo sessions, or with PI_CONDUCTOR_DASHBOARD=1. Set PI_CONDUCTOR_DASHBOARD=0 to disable them. Keep the agent directory outside the checkout.

Trusted server code reads local telemetry under the Pi user directory and talks to local Unix sockets or loopback TCP. The panel does not export tool arguments, model responses, prompts, credentials or question text. Check the originating chat for questions. User messages sent through the panel are delivered to the active run and are subject to its normal audit and model-processing policies. Commands are not retried on disconnect. This plugin does not run models, start shells, or request additional network services.
