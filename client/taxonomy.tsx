import { t } from "../shared/text";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, useToast } from "@getpaseo/plugin/client/react-native";
import { useQueryClient } from "@tanstack/react-query";
import type { PluginTheme } from "@getpaseo/plugin";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { SavedFilter, Module, Pool, TaxonomyOperation } from "../shared/taxonomy";
import { closeSpaceRpc, type SpacePanelSpace } from "../shared/spaces";
import { ActionMenu, Banner, Button, Chip, IconButton, InlineInput, Spacer, fontSize, hairline, radius, space, toneColor } from "./kit";
import { useSpaceConfig, useSpacePanelQuery } from "./space-panel";

/** Where the board sits inside the library: fixed views, a pool, one of its modules, or a saved view. */
export type ScopeSelection =
  | { kind: "all" }
  | { kind: "needs" }
  | { kind: "doing" }
  | { kind: "bugs" }
  | { kind: "pool"; poolId: string }
  | { kind: "module"; poolId: string; moduleId: string }
  | { kind: "filter"; filterId: string };

export interface ScopeStats { pool: Map<string, number>; module: Map<string, number>; all: number; doing: number; bugs: number }

/**
 * The top bar's `需求池 ▾`: one dropdown for the fixed views, pools, their modules and saved views, plus the entry
 * to manage pools/modules/repositories. Replaces the old two-level tab strips.
 */
export function ScopeSelect({ theme, pools, modules, filters, stats, needsCount, value, onChange, onManage, compact = false, disabled = false }: {
  theme: PluginTheme; pools: readonly Pool[]; modules: readonly Module[]; filters: readonly SavedFilter[];
  stats: ScopeStats; needsCount: number; value: ScopeSelection; onChange(value: ScopeSelection): void; onManage(): void; compact?: boolean; disabled?: boolean;
}) {
  const { colors } = theme;
  const [open, setOpen] = useState(false);
  const activePoolId = value.kind === "pool" || value.kind === "module" ? value.poolId : null;
  const activePool = activePoolId ? pools.find(pool => pool.id === activePoolId) ?? null : null;
  const activeModule = value.kind === "module" ? modules.find(module => module.id === value.moduleId) ?? null : null;
  const activeFilter = value.kind === "filter" ? filters.find(filter => filter.id === value.filterId) ?? null : null;
  const label = value.kind === "needs" ? t("library.needs") : value.kind === "doing" ? t("library.doing") : value.kind === "bugs" ? t("library.bugs")
    : value.kind === "module" ? activeModule?.name ?? t("library.all") : value.kind === "pool" ? activePool?.name ?? t("library.all")
      : value.kind === "filter" ? activeFilter?.name ?? t("library.all") : t("library.all");
  const pick = (next: ScopeSelection) => { onChange(next); setOpen(false); };
  const item = (key: string, title: string, count: number | undefined, selected: boolean, onPress: () => void, leading?: string, indent = false) =>
    <Pressable key={key} accessibilityRole="menuitem" accessibilityLabel={title} accessibilityState={{ selected }} onPress={onPress}
      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 38, paddingVertical: space.xs + 2, paddingHorizontal: space.sm, paddingLeft: indent ? space.xl : space.sm,
        borderRadius: radius.sm, backgroundColor: selected ? toneColor(theme, "info", "soft") : pressed ? colors.surface1 : "transparent" })}>
      {leading ? <Icon name={leading} size={14} color={selected ? toneColor(theme, "info", "mark") : colors.foregroundMuted} /> : null}
      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: selected ? "600" : "400" }}>{title}</Text>
      {count !== undefined ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{count}</Text> : null}
    </Pressable>;
  return <>
    <Pressable accessibilityRole="button" accessibilityLabel={t("taxonomyUi.scopeSelect", { name: label })} accessibilityState={{ expanded: open, disabled }} disabled={disabled} onPress={() => setOpen(true)}
      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: space.xs + 2, minHeight: 32, maxWidth: compact ? 132 : 220, paddingHorizontal: space.sm, borderRadius: radius.md,
        borderWidth: hairline, borderColor: colors.border, backgroundColor: pressed ? colors.surface2 : colors.surface1, opacity: disabled ? 0.55 : 1 })}>
      <Icon name="FolderTree" size={14} color={colors.foregroundMuted} />
      <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{label}</Text>
      <Icon name="ChevronDown" size={13} color={colors.foregroundMuted} />
    </Pressable>
    <Modal title={t("taxonomyUi.scopeTitle")} open={open} onOpenChange={setOpen}>
      <Modal.Content contentContainerStyle={{ padding: space.md, gap: 2 }}>
        {item("all", t("library.all"), stats.all, value.kind === "all", () => pick({ kind: "all" }), "ListChecks")}
        {item("needs", t("library.needs"), needsCount, value.kind === "needs", () => pick({ kind: "needs" }), "BellRing")}
        {item("doing", t("library.doing"), stats.doing, value.kind === "doing", () => pick({ kind: "doing" }), "Loader")}
        {item("bugs", t("library.bugs"), stats.bugs, value.kind === "bugs", () => pick({ kind: "bugs" }), "Bug")}
        {pools.length ? <View style={{ height: hairline, backgroundColor: colors.border, marginVertical: space.xs }} /> : null}
        {pools.map(pool => <View key={pool.id}>
          {item(`pool:${pool.id}`, pool.name, stats.pool.get(pool.id) ?? 0, value.kind === "pool" && value.poolId === pool.id, () => pick({ kind: "pool", poolId: pool.id }), "Folder")}
          {modules.filter(module => module.poolId === pool.id).map(module =>
            item(`module:${module.id}`, module.name, stats.module.get(module.id) ?? 0, value.kind === "module" && value.moduleId === module.id, () => pick({ kind: "module", poolId: pool.id, moduleId: module.id }), undefined, true))}
        </View>)}
        {filters.length ? <View style={{ height: hairline, backgroundColor: colors.border, marginVertical: space.xs }} /> : null}
        {filters.map(filter => item(`filter:${filter.id}`, filter.name, undefined, value.kind === "filter" && value.filterId === filter.id, () => pick({ kind: "filter", filterId: filter.id }), "Filter"))}
        <View style={{ height: hairline, backgroundColor: colors.border, marginVertical: space.xs }} />
        <Pressable accessibilityRole="button" accessibilityLabel={t("library.manage")} onPress={() => { setOpen(false); onManage(); }}
          style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 38, paddingHorizontal: space.sm, borderRadius: radius.sm, backgroundColor: pressed ? colors.surface1 : "transparent" })}>
          <Icon name="Settings2" size={14} color={colors.accent} />
          <Text style={{ color: colors.accent, fontSize: fontSize.small, fontWeight: "600" }}>{t("library.manage")}</Text>
        </Pressable>
      </Modal.Content>
    </Modal>
  </>;
}

/** One bound repository in a pool's ordered list, with move up/down and remove. */
function BoundRepoRow({ theme, repo, index, total, onMove, onRemove, disabled }: {
  theme: PluginTheme; repo: { id: string; name: string; path?: string }; index: number; total: number;
  onMove(delta: -1 | 1): void; onRemove(): void; disabled: boolean;
}) {
  const { colors } = theme;
  return <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.sm, paddingHorizontal: space.sm, borderRadius: radius.sm, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface0 }}>
    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, minWidth: 0 }}>
        <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>{repo.name}</Text>
        {index === 0 ? <Chip theme={theme} label={t("library.repoDefault")} tone="info" selected onPress={() => undefined} /> : null}
      </View>
      {repo.path ? <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{repo.path}</Text> : null}
    </View>
    <IconButton theme={theme} icon="ChevronUp" size="sm" label={t("taxonomyUi.repoUp", { name: repo.name })} disabled={disabled || index === 0} onPress={() => onMove(-1)} />
    <IconButton theme={theme} icon="ChevronDown" size="sm" label={t("taxonomyUi.repoDown", { name: repo.name })} disabled={disabled || index === total - 1} onPress={() => onMove(1)} />
    <IconButton theme={theme} icon="X" size="sm" label={t("taxonomyUi.repoRemove", { name: repo.name })} disabled={disabled} onPress={onRemove} />
  </View>;
}

/**
 * Pools, modules, repository bindings and the Space bound to each pool. A pool chip strip picks the pool; its settings
 * stack below as cards (pool, repositories, modules, Space) so the dialog stays readable at any width.
 */
export function TaxonomyManager({ theme, hostId, open, onClose, pools, modules, repos, stats, apply, error, onDismiss, onOpenSpace }: {
  theme: PluginTheme; hostId?: string; open: boolean; onClose: () => void;
  pools: readonly Pool[]; modules: readonly Module[]; repos: readonly { id: string; name: string; path?: string }[];
  stats: { pool: Map<string, number>; module: Map<string, number> };
  apply(operation: TaxonomyOperation): Promise<boolean>; error?: string | null; onDismiss?(): void;
  onOpenSpace?: (workspaceId: string) => void;
}) {
  const { colors } = theme;
  const toast = useToast(), queryClient = useQueryClient();
  const [selectedPoolId, setSelectedPoolId] = useState<string | null>(null);
  const [addingPool, setAddingPool] = useState(false);
  const [poolName, setPoolName] = useState("");
  const [renamingPool, setRenamingPool] = useState<string | null>(null);
  const [poolRename, setPoolRename] = useState("");
  const [addingModuleFor, setAddingModuleFor] = useState<string | null>(null);
  const [moduleName, setModuleName] = useState("");
  const [newModuleRepo, setNewModuleRepo] = useState<string | null>(null);
  const [renamingModule, setRenamingModule] = useState<{ id: string; name: string } | null>(null);
  const [repoPickerModule, setRepoPickerModule] = useState<Module | null>(null);
  const [pendingRepoChange, setPendingRepoChange] = useState<{ module: Module; repoId: string | null } | null>(null);
  const [confirmPoolDelete, setConfirmPoolDelete] = useState<string | null>(null);
  const [confirmUnbind, setConfirmUnbind] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const spacePanel = useSpacePanelQuery(hostId ?? "", open);
  const spaceConfig = useSpaceConfig(hostId ?? "", open);
  const closeSpace = useRpc(closeSpaceRpc);
  const spaces = spacePanel.data?.spaces ?? [];
  const selectedPool = pools.find(pool => pool.id === (selectedPoolId ?? pools[0]?.id)) ?? null;
  const poolModules = selectedPool ? modules.filter(module => module.poolId === selectedPool.id) : [];

  // The Space bound to the pool: its pool key (per-pool), any bound repository's key (per-repo), or the Space's own poolId.
  const spacesOfPool = useMemo(() => {
    if (!selectedPool) return [] as SpacePanelSpace[];
    const keys = new Set([`pool:${selectedPool.id}`, ...(selectedPool.repoIds ?? []).map(repoId => `repo:${repoId}`)]);
    return spaces.filter(space => keys.has(space.entry.key) || space.entry.poolId === selectedPool.id);
  }, [spaces, selectedPool]);
  const boundSpace = spacesOfPool[0] ?? null;

  const submitPool = async () => {
    if (!poolName.trim() || busy) return;
    setLocalError(null);
    if (await apply({ type: "pool.create", name: poolName.trim() })) { setPoolName(""); setAddingPool(false); }
  };
  const submitModule = async (poolId: string) => {
    if (!moduleName.trim() || busy) return;
    setLocalError(null);
    if (await apply({ type: "module.create", poolId, name: moduleName.trim(), repoId: newModuleRepo })) { setModuleName(""); setNewModuleRepo(null); setAddingModuleFor(null); }
  };
  const moveRepo = (pool: Pool, index: number, delta: -1 | 1) => {
    const ids = [...(pool.repoIds ?? [])], to = index + delta;
    if (to < 0 || to >= ids.length) return;
    [ids[index], ids[to]] = [ids[to]!, ids[index]!];
    void apply({ type: "pool.update", id: pool.id, repoIds: ids });
  };
  const toggleRepo = (pool: Pool, repoId: string) => {
    const ids = pool.repoIds ?? [];
    void apply({ type: "pool.update", id: pool.id, repoIds: ids.includes(repoId) ? ids.filter(id => id !== repoId) : [...ids, repoId] });
  };
  const deletePool = async (pool: Pool) => {
    if (busy) return;
    setBusy(true); setLocalError(null);
    try {
      const key = `pool:${pool.id}`;
      const space = spaces.find(entry => entry.entry.key === key || entry.entry.poolId === pool.id);
      if (space && space.entry.state === "active") await closeSpace({ key: space.entry.key });
      if (await apply({ type: "pool.delete", id: pool.id })) {
        setConfirmPoolDelete(null);
        await queryClient.invalidateQueries({ queryKey: ["project-notes", "space-panel"] });
        toast.show(t("taxonomyUi.poolDeleted"), { variant: "success" });
      }
    } catch (failure) { setLocalError(failure instanceof Error ? failure.message : t("taxonomyUi.actionFailed")); }
    finally { setBusy(false); }
  };
  const unbindSpace = async (space: SpacePanelSpace) => {
    if (busy) return;
    setBusy(true); setLocalError(null);
    try {
      await closeSpace({ key: space.entry.key });
      setConfirmUnbind(null);
      await queryClient.invalidateQueries({ queryKey: ["project-notes", "space-panel"] });
      toast.show(t("spaces.spaceClosed"), { variant: "success" });
    } catch (failure) { setLocalError(failure instanceof Error ? failure.message : t("taxonomyUi.actionFailed")); }
    finally { setBusy(false); }
  };
  const confirmModuleRepo = async () => {
    if (!pendingRepoChange || busy) return;
    setBusy(true); setLocalError(null);
    try {
      if (await apply({ type: "module.update", id: pendingRepoChange.module.id, repoId: pendingRepoChange.repoId })) setPendingRepoChange(null);
    } finally { setBusy(false); }
  };
  const message = localError ?? error ?? null;
  const repoLabel = (repoId: string | null | undefined) => repos.find(repo => repo.id === repoId)?.name ?? null;
  const card: object = { gap: space.md, padding: space.md, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 };
  const sectionTitle = (text: string, count?: number) => <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2 }}>
    <Text style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{text}</Text>
    {count !== undefined ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{count}</Text> : null}
  </View>;
  const hint = (text: string) => <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{text}</Text>;
  const modeLabel = spaceConfig?.mode === "per-pool" ? t("workflowSettings.spaceModePerPool") : spaceConfig?.mode === "per-repo" ? t("workflowSettings.spaceModePerRepo") : spaceConfig?.mode === "per-task" ? t("workflowSettings.spaceModePerTask") : "—";
  const isolationLabel = spaceConfig?.isolation === "worktree" ? t("spaceSection.isolationWorktree") : spaceConfig?.isolation === "local" ? t("spaceSection.isolationLocal") : "—";

  return <Modal title={t("library.manage")} open={open} onOpenChange={value => { if (!value) onClose(); }}>
    <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.md }}>
      {hint(t("taxonomyUi.manageHint"))}
      {message ? <Banner theme={theme} tone="danger" message={message} onDismiss={() => { setLocalError(null); onDismiss?.(); }} /> : null}

      <View style={card}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          {sectionTitle(t("taxonomyUi.poolsTitle"), pools.length)}
          <Spacer />
          <Button theme={theme} label={t("library.newPool")} icon="Plus" size="sm" variant="ghost" onPress={() => setAddingPool(value => !value)} />
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2 }}>
          {pools.map(pool => {
            const selected = selectedPool?.id === pool.id;
            return <Pressable key={pool.id} accessibilityRole="button" accessibilityLabel={pool.name} accessibilityState={{ selected }}
              onPress={() => { setSelectedPoolId(pool.id); setConfirmPoolDelete(null); setConfirmUnbind(null); }}
              style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: space.xs + 2, minHeight: 32, paddingHorizontal: space.sm, borderRadius: radius.md,
                borderWidth: hairline, borderColor: selected ? toneColor(theme, "info", "line") : colors.border, backgroundColor: selected ? toneColor(theme, "info", "soft") : pressed ? colors.surface2 : colors.surface0 })}>
              <Icon name="Folder" size={14} color={selected ? toneColor(theme, "info", "mark") : colors.foregroundMuted} />
              <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: selected ? "600" : "400" }}>{pool.name}</Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{stats.pool.get(pool.id) ?? 0}</Text>
            </Pressable>;
          })}
        </View>
        {!pools.length ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("library.emptyPools")}</Text> : null}
        {addingPool ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <InlineInput theme={theme} value={poolName} onChangeText={setPoolName} autoFocus placeholder={t("library.poolName")} onSubmitEditing={() => void submitPool()} minHeight={36} style={{ flex: 1, backgroundColor: colors.surface0 }} />
          <Button theme={theme} label={t("taxonomyUi.createPool")} icon="Plus" size="sm" disabled={!poolName.trim() || busy} onPress={() => void submitPool()} />
          <Button theme={theme} label={t("board.cancel")} size="sm" variant="ghost" onPress={() => { setAddingPool(false); setPoolName(""); }} />
        </View> : null}
      </View>

      {selectedPool ? <>
        <View style={card}>
          {renamingPool === selectedPool.id
            ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
              <InlineInput theme={theme} value={poolRename} onChangeText={setPoolRename} autoFocus minHeight={36} style={{ flex: 1, backgroundColor: colors.surface0 }} />
              <Button theme={theme} label={t("editor.save")} size="sm" disabled={!poolRename.trim() || busy}
                onPress={() => void apply({ type: "pool.update", id: selectedPool.id, name: poolRename.trim() }).then(ok => { if (ok) setRenamingPool(null); })} />
              <Button theme={theme} label={t("board.cancel")} size="sm" variant="ghost" onPress={() => setRenamingPool(null)} />
            </View>
            : <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <Text style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{selectedPool.name}</Text>
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
                  {[t("taxonomyUi.poolTasks", { count: stats.pool.get(selectedPool.id) ?? 0 }), t("taxonomyUi.moduleCount", { count: poolModules.length })].join(t("ui.metaSeparator"))}
                </Text>
              </View>
              <IconButton theme={theme} icon="Pencil" label={t("library.rename")} size="sm" onPress={() => { setRenamingPool(selectedPool.id); setPoolRename(selectedPool.name); }} />
              <IconButton theme={theme} icon="Trash2" label={t("library.deletePool")} tone="danger" size="sm" onPress={() => setConfirmPoolDelete(selectedPool.id)} />
            </View>}
          {confirmPoolDelete === selectedPool.id ? <View style={{ gap: space.sm }}>
            <Banner theme={theme} tone="warning" message={t("taxonomyUi.poolDeleteImpact", { tasks: stats.pool.get(selectedPool.id) ?? 0, space: boundSpace ? boundSpace.entry.title || boundSpace.entry.key : t("taxonomyUi.noSpace") })} />
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
              <Button theme={theme} label={t("board.cancel")} size="sm" onPress={() => setConfirmPoolDelete(null)} />
              <Button theme={theme} label={t("taxonomyUi.poolDeleteConfirm")} tone="danger" size="sm" busy={busy} onPress={() => void deletePool(selectedPool)} />
            </View>
          </View> : null}
        </View>

        <View style={card}>
          {sectionTitle(t("taxonomyUi.reposTitle"))}
          <View style={{ gap: space.xs }}>
            {(selectedPool.repoIds ?? []).map((repoId, index) => {
              const repo = repos.find(entry => entry.id === repoId);
              if (!repo) return null;
              return <BoundRepoRow key={repo.id} theme={theme} repo={repo} index={index} total={(selectedPool.repoIds ?? []).length}
                disabled={busy} onMove={delta => moveRepo(selectedPool, index, delta)} onRemove={() => toggleRepo(selectedPool, repo.id)} />;
            })}
            {!(selectedPool.repoIds ?? []).length ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("library.repoNone")}</Text> : null}
          </View>
          {repos.some(repo => !(selectedPool.repoIds ?? []).includes(repo.id)) ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2 }}>
            {repos.filter(repo => !(selectedPool.repoIds ?? []).includes(repo.id)).map(repo =>
              <Chip key={repo.id} theme={theme} label={repo.name} icon="Plus" onPress={() => { if (!busy) toggleRepo(selectedPool, repo.id); }} />)}
          </View> : null}
          {hint(t("library.repoBindHint"))}
        </View>

        <View style={card}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            {sectionTitle(t("taxonomyUi.modulesTitle"), poolModules.length)}
            <Spacer />
            {addingModuleFor !== selectedPool.id ? <Button theme={theme} label={t("library.newModule")} icon="Plus" size="sm" variant="ghost"
              onPress={() => { setAddingModuleFor(selectedPool.id); setModuleName(""); setNewModuleRepo(null); }} /> : null}
          </View>
          {addingModuleFor === selectedPool.id ? <View style={{ gap: space.sm, padding: space.sm, borderRadius: radius.sm, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface0 }}>
            <View style={{ flexDirection: "row", gap: space.sm }}>
              <InlineInput theme={theme} value={moduleName} onChangeText={setModuleName} autoFocus placeholder={t("library.moduleName")} onSubmitEditing={() => void submitModule(selectedPool.id)} minHeight={36} style={{ flex: 1, backgroundColor: colors.surface1 }} />
              <Button theme={theme} label={t("taxonomyUi.createModule")} size="sm" disabled={!moduleName.trim() || busy} onPress={() => void submitModule(selectedPool.id)} />
              <Button theme={theme} label={t("board.cancel")} size="sm" variant="ghost" onPress={() => { setAddingModuleFor(null); setModuleName(""); setNewModuleRepo(null); }} />
            </View>
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("taxonomyUi.moduleRepoLabel")}</Text>
              {repos.map(repo => <Chip key={repo.id} theme={theme} label={repo.name} selected={newModuleRepo === repo.id} onPress={() => setNewModuleRepo(newModuleRepo === repo.id ? null : repo.id)} />)}
            </View>
          </View> : null}
          {poolModules.map(module => <View key={module.id} style={{ gap: space.sm, padding: space.sm, borderRadius: radius.sm, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface0 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
              {renamingModule?.id === module.id
                ? <>
                  <InlineInput theme={theme} value={renamingModule.name} onChangeText={name => setRenamingModule({ id: module.id, name })} autoFocus minHeight={34} style={{ flex: 1, backgroundColor: colors.surface1 }} />
                  <Button theme={theme} label={t("editor.save")} size="sm" disabled={!renamingModule.name.trim() || busy}
                    onPress={() => void apply({ type: "module.update", id: module.id, name: renamingModule.name.trim() }).then(ok => { if (ok) setRenamingModule(null); })} />
                  <Button theme={theme} label={t("board.cancel")} size="sm" variant="ghost" onPress={() => setRenamingModule(null)} />
                </>
                : <>
                  <Text style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>{module.name}</Text>
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{t("taxonomyUi.moduleTasks", { count: stats.module.get(module.id) ?? 0 })}</Text>
                  <IconButton theme={theme} icon="Pencil" size="sm" label={t("library.rename")} disabled={busy} onPress={() => setRenamingModule({ id: module.id, name: module.name })} />
                  <IconButton theme={theme} icon="Trash2" size="sm" label={t("library.deleteModule")} disabled={busy} onPress={() => void apply({ type: "module.delete", id: module.id })} />
                </>}
            </View>
            {renamingModule?.id !== module.id ? <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("taxonomyUi.moduleRepoLabel")}</Text>
              <Pressable accessibilityRole="button" accessibilityLabel={t("taxonomyUi.moduleRepoLabel")} disabled={busy} onPress={() => setRepoPickerModule(module)}
                style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: space.xs + 2, minHeight: 28, paddingHorizontal: space.sm, borderRadius: radius.md,
                  borderWidth: hairline, borderColor: colors.border, backgroundColor: pressed ? colors.surface2 : colors.surface1 })}>
                <Icon name="GitBranch" size={13} color={colors.foregroundMuted} />
                <Text style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "500" }}>{repoLabel(module.repoId) ?? t("taxonomyUi.repoNone")}</Text>
                <Icon name="ChevronDown" size={12} color={colors.foregroundMuted} />
              </Pressable>
            </View> : null}
            {pendingRepoChange?.module.id === module.id ? <View style={{ gap: space.xs, padding: space.sm, borderRadius: radius.sm, backgroundColor: colors.surface1 }}>
              <Text style={{ color: colors.foreground, fontSize: fontSize.small, lineHeight: 18 }}>{t("taxonomyUi.moduleRepoImpact", { count: stats.module.get(module.id) ?? 0, repo: pendingRepoChange.repoId ? repoLabel(pendingRepoChange.repoId) ?? pendingRepoChange.repoId : t("taxonomyUi.repoNone") })}</Text>
              <View style={{ flexDirection: "row", gap: space.sm }}>
                <Button theme={theme} label={t("board.cancel")} size="sm" disabled={busy} onPress={() => setPendingRepoChange(null)} />
                <Button theme={theme} label={t("taxonomyUi.confirmChange")} size="sm" busy={busy} onPress={() => void confirmModuleRepo()} />
              </View>
            </View> : null}
          </View>)}
          {!poolModules.length && addingModuleFor !== selectedPool.id ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("taxonomyUi.noModules")}</Text> : null}
          {hint(t("taxonomyUi.moduleRepoHint"))}
        </View>

        <View style={card}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
            {sectionTitle(t("taxonomyUi.spaceBindTitle"))}
            <Chip theme={theme} label={t("taxonomyUi.spaceBindBadge")} tone="success" selected onPress={() => undefined} />
          </View>
          {boundSpace ? <>
            <View style={{ gap: space.xs, padding: space.sm, borderRadius: radius.sm, borderWidth: hairline, borderColor: boundSpace.entry.state === "active" ? toneColor(theme, "success", "line") : colors.border, backgroundColor: boundSpace.entry.state === "active" ? toneColor(theme, "success", "soft") : colors.surface0 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
                <Text numberOfLines={1} style={{ flexGrow: 1, flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{boundSpace.entry.title || boundSpace.entry.key}</Text>
                <Text style={{ color: boundSpace.entry.state === "active" ? toneColor(theme, "success", "text") : colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>
                  {t("taxonomyUi.concurrent", { count: spaceConfig?.concurrent ?? 1 })}
                </Text>
              </View>
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>
                {[t("taxonomyUi.spaceCounts", { tasks: boundSpace.tasks.length, pages: boundSpace.pages.length, running: boundSpace.running, queued: boundSpace.queued }), boundSpace.entry.isolation].join(t("ui.metaSeparator"))}
              </Text>
              <Text selectable numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{boundSpace.entry.key}{t("ui.metaSeparator")}{boundSpace.entry.workspaceId}</Text>
              {confirmUnbind === boundSpace.entry.key ? <View style={{ gap: space.sm, paddingTop: space.xs }}>
                <Text style={{ color: colors.foreground, fontSize: fontSize.small, lineHeight: 18 }}>{t("taxonomyUi.unbindConfirm", { running: boundSpace.running, tasks: boundSpace.tasks.length })}</Text>
                <View style={{ flexDirection: "row", gap: space.sm }}>
                  <Button theme={theme} label={t("board.cancel")} size="sm" disabled={busy} onPress={() => setConfirmUnbind(null)} />
                  <Button theme={theme} label={t("taxonomyUi.unbindConfirmAction")} tone="warning" size="sm" busy={busy} onPress={() => void unbindSpace(boundSpace)} />
                </View>
              </View> : <View style={{ flexDirection: "row", gap: space.sm, flexWrap: "wrap" }}>
                {onOpenSpace ? <Button theme={theme} label={t("taxonomyUi.openSpace")} icon="ArrowUpRight" size="sm" onPress={() => onOpenSpace(boundSpace.entry.workspaceId)} /> : null}
                {boundSpace.entry.state === "active" ? <Button theme={theme} label={t("taxonomyUi.unbindSpace")} size="sm" variant="ghost" onPress={() => setConfirmUnbind(boundSpace.entry.key)} /> : null}
              </View>}
            </View>
            {hint(t("taxonomyUi.spaceBindHint"))}
          </> : <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 18 }}>{t("taxonomyUi.noSpaceHint")}</Text>}
        </View>
      </> : null}

      <View style={{ gap: space.xs, paddingTop: space.xs }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("taxonomyUi.policyTitle")}</Text>
          <Text style={{ color: colors.foreground, fontSize: fontSize.small }}>
            {[modeLabel, isolationLabel, t("taxonomyUi.concurrent", { count: spaceConfig?.concurrent ?? 1 })].join(t("ui.metaSeparator"))}
          </Text>
        </View>
        {selectedPool ? <Text selectable numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
          {t("taxonomyUi.bindingKey")}{t("ui.metaSeparator")}pool:{selectedPool.id}{boundSpace ? `${t("ui.metaSeparator")}${boundSpace.entry.workspaceId}` : ""}
        </Text> : null}
        {hint(t("taxonomyUi.dataOwnerHint"))}
      </View>
      <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
        <Button theme={theme} label={t("spacePanelUi.close")} onPress={onClose} />
      </View>
      <ActionMenu theme={theme} title={t("taxonomyUi.moduleRepoLabel")} open={repoPickerModule !== null} onClose={() => setRepoPickerModule(null)}
        actions={repoPickerModule ? [
          ...repos.map(repo => ({ key: repo.id, label: repo.name, icon: repoPickerModule.repoId === repo.id ? "Check" : undefined,
            onPress: () => { if (repoPickerModule.repoId !== repo.id) setPendingRepoChange({ module: repoPickerModule, repoId: repo.id }); } })),
          { key: "none", section: t("taxonomyUi.moduleRepoLabel"), label: t("taxonomyUi.repoNone"), icon: repoPickerModule.repoId ? undefined : "Check",
            onPress: () => { if (repoPickerModule.repoId) setPendingRepoChange({ module: repoPickerModule, repoId: null }); } },
        ] : []} />
    </Modal.Content>
  </Modal>;
}
