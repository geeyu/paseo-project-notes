import type { PmTaskInput } from "../../../shared/admin-contract";
import { TaskService, type MutateTaskResult } from "../../services/task-service";
import type { AdminContext, AdminRuntime } from "../read-queries";

export type { MutateTaskResult };

/** Thin MCP/Admin adapter delegating `pm_task` mutations to the unified `TaskService`. */
export async function mutateTask(
  runtime: AdminRuntime,
  raw: PmTaskInput,
  ctx: AdminContext = {},
): Promise<MutateTaskResult> {
  const service = new TaskService({
    boards: runtime.boards,
    links: runtime.links,
    taxonomy: runtime.taxonomy,
    launches: runtime.launches,
    designs: runtime.designs,
    stateBus: runtime.stateBus,
    outbox: runtime.outbox,
    env: runtime.env,
    onHostObserved: runtime.onHostObserved,
    onTaskDone: runtime.onTaskDone,
    onTaskTransition: runtime.onTaskTransition,
  });
  return service.mutateAdminTask(runtime, raw, ctx);
}
