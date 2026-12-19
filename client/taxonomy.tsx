import { t } from "../shared/text";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, useToast } from "@getpaseo/plugin/client/react-native";
import { useQueryClient } from "@tanstack/react-query";
import type { PluginTheme } from "@getpaseo/plugin";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { SavedFilter, Pool, TaxonomyOperation } from "../shared/taxonomy";
import { closeSpaceRpc, type SpacePanelSpace } from "../shared/spaces";
import { ActionMenu, Banner, Button, Chip, IconButton, InlineInput, Spacer, fontSize, hairline, radius, space, toneColor } from "./kit";
import { WideSheet } from "./wide-sheet";
import { useSpaceConfig, useSpacePanelQuery } from "./space-panel";

/** Where the board sits inside the library: fixed views, a pool or a saved view. */
export type ScopeSelection =
  | { kind: "all" }
  | { kind: "needs" }
  | { kind: "doing" }
  | { kind: "bugs" }
  | { kind: "pool"; poolId: string }
  | { kind: "filter"; filterId: string };

export interface ScopeStats { pool: Map<string, number>; all: number; doing: number; bugs: number }

/**
 * The top bar's `需求池 ▾`: one dropdown for the fixed views, pools and saved views, plus the entry
 * to manage pools and their repositories.
 */
export function ScopeSelect({ theme, pools, filters, stats, needsCount, value, onChange, onManage, compact = false, disabled = false }: {
  theme: PluginTheme; pools: readonly Pool[]; filters: readonly SavedFilter[];
  stats: ScopeStats; needsCount: number; value: ScopeSelection; onChange(value: ScopeSelection): void; onManage(): void; compact?: boolean; disabled?: boolean;
}) {
  const { colors } = theme;
  const [open, setOpen] = useState(false);
  const activePoolId = value.kind === "pool" ? value.poolId : null;
  const activePool = activePoolId ? pools.find(pool => pool.id === activePoolId) ?? null : null;
  const activeFilter = value.kind === "filter" ? filters.find(filter => filter.id === value.filterId) ?? null : null;
  const label = value.kind === "needs" ? t("library.needs") : value.kind === "doing" ? t("library.doing") : value.kind === "bugs" ? t("library.bugs")
    : value.kind === "pool" ? activePool?.name ?? t("library.all")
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
        {pools.map(pool =>
          item(`pool:${pool.id}`, pool.name, stats.pool.get(pool.id) ?? 0, value.kind === "pool" && value.poolId === pool.id, () => pick({ kind: "pool", poolId: pool.id }), "Folder"))}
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

/** One bound repository in a pool's ordered list: star makes it the default, X unbinds it. */
function BoundRepoRow({ theme, repo, isDefault, onSetDefault, onRemove, disabled }: {
  theme: PluginTheme; repo: { id: string; name: string; path?: string }; isDefault: boolean;
  onSetDefault(): void; onRemove(): void; disabled: boolean;
}) {
  const { colors } = theme;
  return <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.sm, paddingHorizontal: space.sm, borderRadius: radius.sm, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface0 }}>
    <IconButton theme={theme} icon="Star" size="sm" active={isDefault} tone={isDefault ? "warning" : undefined} label={isDefault ? t("library.repoDefault") : t("taxonomyUi.setDefaultRepo", { name: repo.name })}
      disabled={disabled} onPress={isDefault ? () => undefined : onSetDefault} />
    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, minWidth: 0 }}>
        <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>{repo.name}</Text>
        {isDefault ? <Text style={{ color: toneColor(theme, "warning"), fontSize: fontSize.meta, fontWeight: "600" }}>{t("library.repoDefault")}</Text> : null}
      </View>
      {repo.path ? <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{repo.path}</Text> : null}
    </View>
    <IconButton theme={theme} icon="X" size="sm" label={t("taxonomyUi.repoRemove", { name: repo.name })} disabled={disabled} onPress={onRemove} />
  </View>;
}

/**
 * Pools, their repository bindings and the Space bound to each pool. A pool chip strip picks the pool; its settings
 * stack below as cards (pool, repositories, Space) so the dialog stays readable at any width.
 */
export function TaxonomyManager({ theme, hostId, open, onClose, pools, repos, stats, apply, error, onDismiss, onOpenSpace }: {
  theme: PluginTheme; hostId?: string; open: boolean; onClose: () => void;
  pools: readonly Pool[]; repos: readonly { id: string; name: string; path?: string }[];
  stats: { pool: Map<string, number> };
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
  const [addRepoOpen, setAddRepoOpen] = useState(false);
  const [confirmPoolDelete, setConfirmPoolDelete] = useState<string | null>(null);
  const [confirmUnbind, setConfirmUnbind] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const spacePanel = useSpacePanelQuery(hostId ?? "", open);
  const spaceConfig = useSpaceConfig(hostId ?? "", open);
  const closeSpace = useRpc(closeSpaceRpc);
  const spaces = spacePanel.data?.spaces ?? [];
  const selectedPool = pools.find(pool => pool.id === (selectedPoolId ?? pools[0]?.id)) ?? null;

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
  const setDefaultRepo = (pool: Pool, index: number) => {
    const ids = [...(pool.repoIds ?? [])];
    if (index <= 0 || index >= ids.length) return;
    const [picked] = ids.splice(index, 1);
    ids.unshift(picked!);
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
  const message = localError ?? error ?? null;
  const card: object = { gap: space.md, padding: space.md, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 };
  const sectionTitle = (text: string, count?: number) => <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2 }}>
    <Text style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{text}</Text>
    {count !== undefined ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{count}</Text> : null}
  </View>;
  const hint = (text: string) => <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{text}</Text>;
  const modeLabel = spaceConfig?.mode === "per-pool" ? t("workflowSettings.spaceModePerPool") : spaceConfig?.mode === "per-repo" ? t("workflowSettings.spaceModePerRepo") : spaceConfig?.mode === "per-task" ? t("workflowSettings.spaceModePerTask") : "—";
  const isolationLabel = spaceConfig?.isolation === "worktree" ? t("spaceSection.isolationWorktree") : spaceConfig?.isolation === "local" ? t("spaceSection.isolationLocal") : "—";

  return <WideSheet theme={theme} title={t("library.manage")} open={open} onClose={onClose} maxWidth={860}>
    <View style={{ gap: space.md }}>
      {hint(t("taxonomyUi.manageHint"))}
      {message ? <Banner theme={theme} tone="danger" message={message} onDismiss={() => { setLocalError(null); onDismiss?.(); }} /> : null}

      <View style={card}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
          {sectionTitle(t("taxonomyUi.poolsTitle"), pools.length)}
          <Spacer />
          {selectedPool ? <>
            <IconButton theme={theme} icon="Pencil" label={t("library.rename")} size="sm" onPress={() => { setRenamingPool(selectedPool.id); setPoolRename(selectedPool.name); }} />
            <IconButton theme={theme} icon="Trash2" label={t("library.deletePool")} tone="danger" size="sm" onPress={() => setConfirmPoolDelete(selectedPool.id)} />
          </> : null}
          <Button theme={theme} label={t("library.newPool")} icon="Plus" size="sm" variant="ghost" onPress={() => setAddingPool(value => !value)} />
        </View>
        {selectedPool && renamingPool === selectedPool.id ? <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
          <InlineInput theme={theme} value={poolRename} onChangeText={setPoolRename} autoFocus minHeight={36} style={{ flexGrow: 1, flexShrink: 1, minWidth: 140, backgroundColor: colors.surface0 }} />
          <Button theme={theme} label={t("editor.save")} size="sm" disabled={!poolRename.trim() || busy}
            onPress={() => void apply({ type: "pool.update", id: selectedPool.id, name: poolRename.trim() }).then(ok => { if (ok) setRenamingPool(null); })} />
          <Button theme={theme} label={t("board.cancel")} size="sm" variant="ghost" onPress={() => setRenamingPool(null)} />
        </View> : null}
        {selectedPool && confirmPoolDelete === selectedPool.id ? <View style={{ gap: space.sm }}>
          <Banner theme={theme} tone="warning" message={t("taxonomyUi.poolDeleteImpact", { tasks: stats.pool.get(selectedPool.id) ?? 0, space: boundSpace ? boundSpace.entry.title || boundSpace.entry.key : t("taxonomyUi.noSpace") })} />
          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
            <Button theme={theme} label={t("board.cancel")} size="sm" onPress={() => setConfirmPoolDelete(null)} />
            <Button theme={theme} label={t("taxonomyUi.poolDeleteConfirm")} tone="danger" size="sm" busy={busy} onPress={() => void deletePool(selectedPool)} />
          </View>
        </View> : null}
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
        {addingPool ? <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
          <InlineInput theme={theme} value={poolName} onChangeText={setPoolName} autoFocus placeholder={t("library.poolName")} onSubmitEditing={() => void submitPool()} minHeight={36} style={{ flexGrow: 1, flexShrink: 1, minWidth: 140, backgroundColor: colors.surface0 }} />
          <Button theme={theme} label={t("taxonomyUi.createPool")} icon="Plus" size="sm" disabled={!poolName.trim() || busy} onPress={() => void submitPool()} />
          <Button theme={theme} label={t("board.cancel")} size="sm" variant="ghost" onPress={() => { setAddingPool(false); setPoolName(""); }} />
        </View> : null}
      </View>

      {selectedPool ? <>
        <View style={card}>
          {sectionTitle(t("taxonomyUi.reposTitle"))}
          <View style={{ gap: space.xs }}>
            {(selectedPool.repoIds ?? []).map((repoId, index) => {
              const repo = repos.find(entry => entry.id === repoId);
              if (!repo) return null;
              return <BoundRepoRow key={repo.id} theme={theme} repo={repo} isDefault={index === 0}
                disabled={busy} onSetDefault={() => setDefaultRepo(selectedPool, index)} onRemove={() => toggleRepo(selectedPool, repo.id)} />;
            })}
            {!(selectedPool.repoIds ?? []).length ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("library.repoNone")}</Text> : null}
          </View>
          {repos.some(repo => !(selectedPool.repoIds ?? []).includes(repo.id)) ? <View style={{ flexDirection: "row" }}>
            <Button theme={theme} label={t("taxonomyUi.addRepo")} icon="Plus" size="sm" variant="secondary" disabled={busy} onPress={() => setAddRepoOpen(true)} />
          </View> : null}
          {hint(t("library.repoBindHint"))}
        </View>

      </> : null}

      <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
        <Button theme={theme} label={t("spacePanelUi.close")} onPress={onClose} />
      </View>
      <ActionMenu theme={theme} title={t("taxonomyUi.addRepo")} open={addRepoOpen} onClose={() => setAddRepoOpen(false)}
        actions={selectedPool ? repos.filter(repo => !(selectedPool.repoIds ?? []).includes(repo.id)).map(repo => ({
          key: repo.id, label: repo.name, icon: "Plus",
          onPress: () => { if (!busy) toggleRepo(selectedPool, repo.id); },
        })) : []} />
    </View>
  </WideSheet>;
}
