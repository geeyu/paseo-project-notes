import type { PmLinkInput } from "../../../shared/admin-contract";
import { SpaceBindingService } from "../../services/space-binding-service";
import type { AdminContext, AdminRuntime } from "../read-queries";

/** Thin MCP/Admin adapter delegating `pm_link` mutations to `SpaceBindingService`. */
export async function mutateLink(runtime: AdminRuntime, raw: PmLinkInput, ctx: AdminContext = {}) {
  const service = new SpaceBindingService({
    boards: runtime.boards,
    taxonomy: runtime.taxonomy,
    links: runtime.links,
    launches: runtime.launches,
    stateBus: runtime.stateBus,
    outbox: runtime.outbox,
    env: runtime.env,
    onHostObserved: runtime.onHostObserved,
  });
  return service.mutateLink(runtime, raw, ctx);
}
