import type { PluginClientContext } from "@getpaseo/plugin/client";
import { onTextChange } from "../shared/i18n";
import { reconcileNowRpc } from "../shared/reconcile";
import {
  PROJECT_ACTION_TIMELINE_KIND,
  TURN_DIGEST_TIMELINE_KIND,
  projectActionTimelineSchema,
  turnDigestTimelineSchema,
} from "../shared/space-checklist";
import { t } from "../shared/text";
import { showComposerNotice } from "./composer-notice";
import type { ExtendedHookServices } from "./native-hooks/cockpit-bridge";
import {
  SpaceStatusBadges,
  createNewWorkspaceProjectField,
  registerHeaderHubButton,
} from "./native-hooks/header-button";
import { createTimelineCards } from "./native-hooks/timeline-cards";

export interface NativeHooksDeps {
  services: ExtendedHookServices;
  /** Optional localized helper from `createClientI18n`; falls back to `onTextChange` when omitted. */
  localized?: (register: () => (() => void) | readonly (() => void)[]) => () => void;
}

/**
 * Registers Paseo-native hooks in the resident boot bundle with minimalist chat chrome:
 * 1. Single top-right workspace header toggle (`project-notes-hub`, unified `"ListChecks"` icon): toggles Current Space panel cleanly
 * 2. Sidebar workspace row badge (`space-status`): strictly <= 1 badge with priority `needs > doing > activeTasks`
 * 3. New workspace project pool selector (`space-project-pool`)
 * 4. Timeline renderers: `turn-digest` (1-line summary when 0 transitions, 1-click undo card otherwise) & `project-action`
 * 5. Streamlined slash commands (`/summary`, `/design`) + `toggle-space-cockpit` & `toggle-project-sidebar` actions
 */
export function contributeNativeHooks(client: PluginClientContext, deps: NativeHooksDeps): () => void {
  const { services } = deps;
  const removers: (() => void)[] = [];
  const own = (remove: (() => void) | void) => {
    if (typeof remove === "function") removers.push(remove);
  };
  const safeRun = (label: string, fn: () => void) => {
    try {
      fn();
    } catch (error) {
      // Never let a single optional native hook abort the entire plugin boot on an older or stricter client.
      console.error(`[paseo-project-notes] ${label} registration skipped:`, error);
    }
  };

  const registerLocalized = (register: () => (() => void) | readonly (() => void)[]) => {
    if (deps.localized) {
      own(deps.localized(register));
      return;
    }
    const runCleanup = (val: (() => void) | readonly (() => void)[]) => {
      if (typeof val === "function") val();
      else val.forEach(fn => fn());
    };
    let current = register();
    const stopText = onTextChange(() => {
      runCleanup(current);
      current = register();
    });
    own(() => {
      stopText();
      runCleanup(current);
    });
  };

  // ---- 1. Single Top-Right Header Toggle (`project-notes-hub`) ----------------------------
  if (typeof client.addHeaderButton === "function") {
    own(registerHeaderHubButton(client, services));
  }

  // ---- 2. Sidebar Workspace Row Badge (`<= 1` badge: needs > doing > activeTasks) ---------
  if (typeof client.addWorkspaceRowBadgeItem === "function") {
    safeRun("workspace-row-badge", () =>
      registerLocalized(() =>
        client.addWorkspaceRowBadgeItem({
          id: "space-status",
          title: t("boot.headerHubTitle"),
          icon: "ListChecks",
          Component: SpaceStatusBadges,
        }),
      ),
    );
  }

  // ---- 3. New Workspace Project Pool Selector (`addNewWorkspaceItem`) ---------------------
  if (typeof client.addNewWorkspaceItem === "function") {
    const NewWorkspaceProjectField = createNewWorkspaceProjectField(client);
    safeRun("new-workspace-item", () =>
      own(
        client.addNewWorkspaceItem({
          id: "space-project-pool",
          Component: NewWorkspaceProjectField,
        }),
      ),
    );
  }

  // ---- 4. Timeline Renderers (`turn-digest` + interactive `project-action`) ---------------
  if (typeof client.addTimelineRenderer === "function") {
    const { TurnDigestCard, ProjectActionCard } = createTimelineCards(client, services);

    safeRun("timeline-renderer-turn-digest", () =>
      own(
        client.addTimelineRenderer({
          kind: TURN_DIGEST_TIMELINE_KIND,
          version: 1,
          schema: turnDigestTimelineSchema,
          Component: TurnDigestCard,
        }),
      ),
    );

    safeRun("timeline-renderer-project-action", () =>
      own(
        client.addTimelineRenderer({
          kind: PROJECT_ACTION_TIMELINE_KIND,
          version: 1,
          schema: projectActionTimelineSchema,
          Component: ProjectActionCard,
        }),
      ),
    );
  }

  // ---- 5. Streamlined Slash Commands (`/summary`, `/design`) ------------------------------
  if (typeof client.addSlashCommand === "function") {
    safeRun("slash-commands", () =>
      registerLocalized(() => [
        client.addSlashCommand({
          name: "summary",
          description: t("boot.summaryDescription"),
          argumentHint: "",
          context: "workspace",
          async onSubmit(context) {
            const res = await context.rpc(reconcileNowRpc, {
              scope: "workspace",
              workspaceId: context.workspace.id,
              dryRun: false,
            });
            if (res.aiStatus === "unavailable" || res.aiStatus === "failed") {
              showComposerNotice(
                context.paseo,
                t("boot.summaryUnavailable", { error: res.error || res.skippedReason || t("board.operationFailed") }),
              );
              return;
            }
            showComposerNotice(context.paseo, t("boot.summaryDone"));
          },
        }),
        client.addSlashCommand({
          name: "design",
          description: t("boot.designCmdDescription"),
          argumentHint: "",
          context: "workspace",
          onSubmit(context) {
            if (services.openLatestDesignDialog?.(context.workspace.id)) return;
            try {
              context.workspaceLayout.open({ panelId: "project-notes" }, { placement: { type: "beside" } });
            } catch {
              context.openScreen({ screenId: "notes", params: { view: "design" } });
            }
          },
        }),
      ]),
    );
  }

  // ---- 6. Actions, Keybinding & Command Center (`toggle-space-cockpit`, `toggle-project-sidebar`)
  if (typeof client.addAction === "function") {
    safeRun("toggle-cockpit-action", () => {
      registerLocalized(() => {
        const cleanups: (() => void)[] = [
          client.addAction({
            id: "toggle-space-cockpit",
            title: t("boot.headerHubTitle"),
            icon: "ListChecks",
            context: "workspace",
            run({ workspaceLayout }) {
              try {
                const state = typeof workspaceLayout.get === "function" ? workspaceLayout.get() : null;
                const existing = state?.tabs.find(
                  tab => tab.panelId === "project-notes" || tab.panelId.endsWith("/project-notes"),
                );
                if (existing && typeof workspaceLayout.close === "function") {
                  workspaceLayout.close(existing.id);
                  return;
                }
              } catch {
                // Fall through to open when layout inspection is unavailable.
              }
              workspaceLayout.open({ panelId: "project-notes" }, { placement: { type: "beside" } });
            },
          }),
          client.addAction({
            id: "toggle-project-sidebar",
            title: t("boot.sidebarTreeToggle"),
            icon: "Folder",
            context: "global",
            run() {
              if (typeof client.sidebarView?.toggle === "function") {
                void client.sidebarView.toggle("project-tree");
              }
            },
          }),
        ];
        if (typeof client.addCommandCenterItem === "function") {
          cleanups.push(
            client.addCommandCenterItem({
              id: "toggle-project-sidebar",
              action: "toggle-project-sidebar",
              keywords: ["sidebar", "tree", "project", t("boot.sidebarTreeTitle"), t("boot.keywordProjects")],
            }),
          );
        }
        return cleanups;
      });
      if (typeof client.addKeybinding === "function") {
        safeRun("toggle-cockpit-keybinding", () =>
          own(
            client.addKeybinding({
              action: "toggle-space-cockpit",
              combo: "Mod+Shift+L",
            }),
          ),
        );
      }
    });
  }

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    const failures: unknown[] = [];
    for (const remove of [...removers].reverse()) {
      try {
        remove();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) {
      throw new AggregateError(failures, t("boot.unloadFailed"));
    }
  };
}
