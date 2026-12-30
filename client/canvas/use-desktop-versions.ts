import { useCallback, useMemo } from "react";
import {
  deriveVersionTree,
  type Artboard,
  type ArtboardLayout,
  type DesignWorkflowFile,
} from "../../shared/canvas/design";
import { deleteManualArtboard, updateManualArtboard, type DesignView } from "../../shared/canvas/rpc";
import { usePluginQueryClient } from "../queries/keys";
import { describeError, type CallRpc } from "./types";
import type { DesignControllerToast } from "./use-design-controller";
import {
  invalidateDesignLibraryForHost,
  resolveCanvasHostId,
  type DesignSessionResult,
} from "./use-design-session";
import {
  addManualArtboardRpc,
  forkDesignVersionRpc,
  saveDesignVersionRpc,
  setPrimaryDesignVersionRpc,
  switchDesignVersionRpc,
  type WorkflowTranslate,
} from "./use-design-workflow";

/** Desktop-only version/fork tree & manual artboard actions (kept out of mobile bundle). */
export function useDesktopVersionActions(opts: {
  hostId?: string | null;
  workspaceId: string;
  slug: string;
  workflow: DesignWorkflowFile | null;
  callRpc: CallRpc;
  t: WorkflowTranslate;
  session: DesignSessionResult;
  toast?: DesignControllerToast | null;
  actionBusy: string | null;
  setActionBusy(busy: string | null): void;
  setActionError(err: string | null): void;
  setNotice(msg: string | null): void;
  refreshAfterMutation(): Promise<void>;
  onExitSnapshotPreview?(): void;
  onSyncView?(view: DesignView): void;
}) {
  const {
    hostId, workspaceId, slug, workflow, callRpc, t, session, toast,
    actionBusy, setActionBusy, setActionError, setNotice, refreshAfterMutation,
    onExitSnapshotPreview, onSyncView,
  } = opts;
  const resolvedHostId = resolveCanvasHostId(hostId);
  const queryClient = usePluginQueryClient();

  const versionTree = useMemo(() => deriveVersionTree(workflow), [workflow]);
  const availableBaselines = useMemo(
    () =>
      workflow?.versions?.length
        ? [...versionTree.versions].reverse().map((node) => node.id)
        : [...(workflow?.baselines ?? [])].reverse().map((b) => b.version),
    [versionTree.versions, workflow?.baselines, workflow?.versions],
  );

  const run = useCallback(
    <T,>(busyKey: string, fn: () => Promise<T>): Promise<T | null> => {
      if (!slug || actionBusy) return Promise.resolve(null);
      setActionBusy(busyKey);
      setActionError(null);
      return fn()
        .catch((failure) => {
          const msg = t("actionFailed", { error: describeError(failure) });
          setActionError(msg);
          toast?.show(msg, { variant: "error" });
          return null;
        })
        .finally(() => setActionBusy(null));
    },
    [actionBusy, setActionBusy, setActionError, slug, t, toast],
  );

  const notifyOk = useCallback(
    (msg: string) => {
      setNotice(msg);
      toast?.show(msg, { variant: "success" });
    },
    [setNotice, toast],
  );

  const syncAfterBoardMutation = useCallback(
    (msg: string) =>
      session.refetch().then((nextView) => {
        if (nextView) onSyncView?.(nextView);
        void invalidateDesignLibraryForHost(queryClient, resolvedHostId);
        notifyOk(msg);
        return nextView;
      }),
    [notifyOk, onSyncView, queryClient, resolvedHostId, session.refetch],
  );

  const runVersion = useCallback(
    <T extends { workflow: DesignWorkflowFile }>(
      busyKey: string,
      call: () => Promise<T>,
      msg?: (out: T) => string,
      refetch = false,
    ): Promise<boolean> =>
      run(busyKey, () =>
        call().then((out) => {
          session.updateWorkflow(out.workflow, slug);
          if (refetch) onExitSnapshotPreview?.();
          if (msg) notifyOk(msg(out));
          const sync = refetch
            ? session.refetch().then((nextView) => {
                if (nextView) onSyncView?.(nextView);
                return refreshAfterMutation();
              })
            : refreshAfterMutation();
          return sync.then(() => true);
        }),
      ).then((r) => r === true),
    [notifyOk, onExitSnapshotPreview, onSyncView, refreshAfterMutation, run, session.refetch, session.updateWorkflow, slug],
  );

  const saveVersion = useCallback(
    (note?: string) =>
      runVersion(
        "save-version",
        () => saveDesignVersionRpc(callRpc, { workspaceId, slug, ...(note?.trim() ? { note: note.trim() } : {}) }),
        (o) => t("versionSavedToast", { label: o.versionNode.label }),
        true,
      ),
    [callRpc, runVersion, slug, t, workspaceId],
  );

  const forkVersion = useCallback(
    (fromVersionId: string, branch: string) =>
      branch.trim()
        ? runVersion(
            "fork-version",
            () => forkDesignVersionRpc(callRpc, { workspaceId, slug, fromVersionId, branch: branch.trim() }),
            (o) => t("versionForkedToast", { label: o.versionNode.label }),
            true,
          )
        : Promise.resolve(false),
    [callRpc, runVersion, slug, t, workspaceId],
  );

  const switchVersion = useCallback(
    (versionId: string) =>
      runVersion(
        "switch-version",
        () => switchDesignVersionRpc(callRpc, { workspaceId, slug, versionId }),
        (o) => t("versionSwitchedToast", { label: o.activeVersion.label }),
        true,
      ),
    [callRpc, runVersion, slug, t, workspaceId],
  );

  const setPrimaryVersion = useCallback(
    (versionId: string) =>
      runVersion("set-primary-version", () => setPrimaryDesignVersionRpc(callRpc, { workspaceId, slug, versionId })),
    [callRpc, runVersion, slug, workspaceId],
  );

  const addArtboard = useCallback(
    (input: { title: string; layout?: ArtboardLayout }): Promise<{ artboard: Artboard; nextView: DesignView | null } | null> => {
      const clean = input.title.trim();
      if (!clean) return Promise.resolve(null);
      return run("add-artboard", () =>
        addManualArtboardRpc(callRpc, { workspaceId, slug, title: clean, ...(input.layout ? { layout: input.layout } : {}) })
          .then((out) => syncAfterBoardMutation(t("addArtboardCreatedToast", { title: out.artboard.title })).then((nextView) => ({ artboard: out.artboard, nextView }))),
      );
    },
    [callRpc, run, slug, syncAfterBoardMutation, t, workspaceId],
  );

  const updateArtboard = useCallback(
    (
      artboardId: string,
      patch: { title?: string; width?: number; group?: string },
    ): Promise<{ artboard: Artboard; nextView: DesignView | null } | null> => {
      const cleanTitle = patch.title?.trim();
      return run("update-artboard", () =>
        callRpc(updateManualArtboard, {
          workspaceId,
          slug,
          artboardId,
          ...(cleanTitle ? { title: cleanTitle } : {}),
          ...(typeof patch.width === "number" && Number.isFinite(patch.width) ? { width: Math.round(patch.width) } : {}),
          ...(patch.group?.trim() ? { group: patch.group.trim() } : {}),
        }).then((out) => syncAfterBoardMutation(t("artboardUpdated")).then((nextView) => ({ artboard: out.artboard, nextView }))),
      );
    },
    [callRpc, run, slug, syncAfterBoardMutation, t, workspaceId],
  );

  const deleteArtboard = useCallback(
    (artboardId: string): Promise<{ removedId: string; remainingCount: number; nextView: DesignView | null } | null> =>
      run("delete-artboard", () =>
        callRpc(deleteManualArtboard, { workspaceId, slug, artboardId })
          .then((out) => syncAfterBoardMutation(t("artboardDeleted")).then((nextView) => ({ removedId: out.removedId, remainingCount: out.remainingCount, nextView }))),
      ),
    [callRpc, run, slug, syncAfterBoardMutation, t, workspaceId],
  );

  return {
    versionNodes: versionTree.versions,
    currentVersionId: versionTree.currentVersionId,
    primaryVersionId: versionTree.primaryVersionId,
    availableBaselines,
    saveVersion,
    forkVersion,
    switchVersion,
    setPrimaryVersion,
    addArtboard,
    updateArtboard,
    deleteArtboard,
  };
}
