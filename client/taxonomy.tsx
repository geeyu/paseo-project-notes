import { t } from "../shared/text";
import { Icon, Modal, useToast } from "@getpaseo/plugin/client/react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { SavedFilter, Pool, TaxonomyOperation } from "../shared/taxonomy";
import { ActionMenu, Banner, Button, Chip, IconButton, InlineInput, Spacer, fontSize, hairline, radius, space, toneColor } from "./kit";
import { WideSheet } from "./wide-sheet";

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
export function ScopeSelect({ theme, pools, filters, stats, needsCount, value, onChange, onManage, compact = false, disabled = false, poolOnly = false }: {
  theme: PluginTheme; pools: readonly Pool[]; filters: readonly SavedFilter[];
  stats: ScopeStats; needsCount: number; value: ScopeSelection; onChange(value: ScopeSelection): void; onManage(): void; compact?: boolean; disabled?: boolean;
  poolOnly?: boolean;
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
        borderRadius: radius.sm, backgroundColor: selected ? toneColor(theme, "accent", "soft") : pressed ? colors.surface1 : "transparent" })}>
      {leading ? <Icon name={leading} size={14} color={selected ? toneColor(theme, "accent", "mark") : colors.foregroundMuted} /> : null}
      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: selected ? "600" : "400" }}>{title}</Text>
      {count !== undefined ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{count}</Text> : null}
    </Pressable>;
  const active = value.kind !== "all";
  return <>
    <Pressable testID="project-scope" accessibilityRole="button" accessibilityLabel={t("taxonomyUi.scopeSelect", { name: label })} accessibilityState={{ expanded: open, disabled, selected: active }} disabled={disabled} onPress={() => setOpen(true)}
      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: space.xs + 2, minHeight: 30, maxWidth: compact ? 148 : 220, paddingHorizontal: space.sm, borderRadius: radius.full,
        borderWidth: hairline, borderColor: active ? toneColor(theme, "accent", "line") : colors.border, backgroundColor: active ? toneColor(theme, "accent", "soft") : pressed ? colors.surface2 : colors.surface1, opacity: disabled ? 0.55 : 1 })}>
      <Icon name="FolderTree" size={13} color={active ? toneColor(theme, "accent", "mark") : colors.foregroundMuted} />
      <Text numberOfLines={1} style={{ color: active ? toneColor(theme, "accent", "text") : colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{label}</Text>
      <Icon name="ChevronDown" size={13} color={active ? toneColor(theme, "accent", "mark") : colors.foregroundMuted} />
    </Pressable>
    <Modal title={t("taxonomyUi.scopeTitle")} open={open} onOpenChange={setOpen}>
      <Modal.Content contentContainerStyle={{ padding: space.md, gap: 2 }}>
        {item("all", t("library.all"), stats.all, value.kind === "all", () => pick({ kind: "all" }), "ListChecks")}
        {poolOnly ? null : item("needs", t("library.needs"), needsCount, value.kind === "needs", () => pick({ kind: "needs" }), "BellRing")}
        {poolOnly ? null : item("doing", t("library.doing"), stats.doing, value.kind === "doing", () => pick({ kind: "doing" }), "Loader")}
        {poolOnly ? null : item("bugs", t("library.bugs"), stats.bugs, value.kind === "bugs", () => pick({ kind: "bugs" }), "Bug")}
        {(poolOnly || pools.length) ? <View style={{ height: hairline, backgroundColor: colors.border, marginVertical: space.xs }} /> : null}
        {pools.map(pool =>
          item(`pool:${pool.id}`, pool.name, stats.pool.get(pool.id) ?? 0, value.kind === "pool" && value.poolId === pool.id, () => pick({ kind: "pool", poolId: pool.id }), "Folder"))}
        {!poolOnly && filters.length ? <View style={{ height: hairline, backgroundColor: colors.border, marginVertical: space.xs }} /> : null}
        {poolOnly ? null : filters.map(filter => item(`filter:${filter.id}`, filter.name, undefined, value.kind === "filter" && value.filterId === filter.id, () => pick({ kind: "filter", filterId: filter.id }), "Filter"))}
        <View style={{ height: hairline, backgroundColor: colors.border, marginVertical: space.xs }} />
        <Pressable accessibilityRole="button" accessibilityLabel={t("library.manage")} onPress={() => { setOpen(false); onManage(); }}
          style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 38, paddingHorizontal: space.sm, borderRadius: radius.sm, backgroundColor: pressed ? colors.surface1 : "transparent" })}>
          <Icon name="Settings2" size={14} color={toneColor(theme, "accent", "mark")} />
          <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.small, fontWeight: "600" }}>{t("library.manage")}</Text>
        </Pressable>
      </Modal.Content>
    </Modal>
  </>;
}

/** One bound repository in a pool's ordered list: star makes it the default, X unbinds it. */
function BoundRepoRow({ theme, repo, isDefault, last = false, onSetDefault, onRemove, disabled }: {
  theme: PluginTheme; repo: { id: string; name: string; path?: string }; isDefault: boolean; last?: boolean;
  onSetDefault(): void; onRemove(): void; disabled: boolean;
}) {
  const { colors } = theme;
  return <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.sm, paddingHorizontal: space.xs,
    borderBottomWidth: last ? 0 : hairline, borderBottomColor: colors.border }}>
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

/** Projects and the repositories they launch from. A chip strip picks the project; its details live in one card. */
export function TaxonomyManager({ theme, open, onClose, pools, repos, stats, apply, error, onDismiss }: {
  theme: PluginTheme; open: boolean; onClose: () => void;
  pools: readonly Pool[]; repos: readonly { id: string; name: string; path?: string }[];
  stats: { pool: Map<string, number> };
  apply(operation: TaxonomyOperation): Promise<boolean>; error?: string | null; onDismiss?(): void;
}) {
  const { colors } = theme;
  const toast = useToast();
  const [selectedPoolId, setSelectedPoolId] = useState<string | null>(null);
  const [addingPool, setAddingPool] = useState(false);
  const [poolName, setPoolName] = useState("");
  const [renamingPool, setRenamingPool] = useState<string | null>(null);
  const [poolRename, setPoolRename] = useState("");
  const [addRepoOpen, setAddRepoOpen] = useState(false);
  const [confirmPoolDelete, setConfirmPoolDelete] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const selectedPool = pools.find(pool => pool.id === (selectedPoolId ?? pools[0]?.id)) ?? null;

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
      if (await apply({ type: "pool.delete", id: pool.id })) {
        setConfirmPoolDelete(null);
        toast.show(t("taxonomyUi.poolDeleted"), { variant: "success" });
      }
    } catch (failure) { setLocalError(failure instanceof Error ? failure.message : t("taxonomyUi.actionFailed")); }
    finally { setBusy(false); }
  };
  const message = localError ?? error ?? null;
  const card: object = { gap: space.md, padding: space.md, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 };
  const deleteCount = selectedPool ? stats.pool.get(selectedPool.id) ?? 0 : 0;
  const addableRepos = selectedPool ? repos.filter(repo => !(selectedPool.repoIds ?? []).includes(repo.id)) : [];

  return <WideSheet theme={theme} title={t("taxonomyUi.title")} open={open} onClose={onClose} maxWidth={860}>
    <View style={{ gap: space.md }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("taxonomyUi.manageHint")}</Text>
      {message ? <Banner theme={theme} tone="danger" message={message} onDismiss={() => { setLocalError(null); onDismiss?.(); }} /> : null}

      <View style={{ gap: space.sm }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Text style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{t("taxonomyUi.poolsTitle")} ({pools.length})</Text>
          <Spacer />
          <Button theme={theme} label={t("taxonomyUi.newPool")} icon="Plus" size="sm" variant="secondary" onPress={() => setAddingPool(value => !value)} />
        </View>
        {addingPool ? <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
          <InlineInput theme={theme} value={poolName} onChangeText={setPoolName} autoFocus placeholder={t("taxonomyUi.poolName")} onSubmitEditing={() => void submitPool()} minHeight={36} style={{ flexGrow: 1, flexShrink: 1, minWidth: 140, backgroundColor: colors.surface0 }} />
          <Button theme={theme} label={t("taxonomyUi.createPool")} icon="Plus" size="sm" disabled={!poolName.trim() || busy} onPress={() => void submitPool()} />
          <Button theme={theme} label={t("board.cancel")} size="sm" variant="ghost" onPress={() => { setAddingPool(false); setPoolName(""); }} />
        </View> : null}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2 }}>
          {pools.map(pool => {
            const selected = selectedPool?.id === pool.id;
            return <Pressable key={pool.id} accessibilityRole="button" accessibilityLabel={pool.name} accessibilityState={{ selected }}
              onPress={() => { setSelectedPoolId(pool.id); setConfirmPoolDelete(null); }}
              style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: space.xs + 2, minHeight: 32, paddingHorizontal: space.sm, borderRadius: radius.md,
                borderWidth: hairline, borderColor: selected ? colors.accent : colors.border, backgroundColor: selected ? toneColor(theme, "accent", "soft") : pressed ? colors.surface2 : colors.surface0 })}>
              <Icon name="Folder" size={14} color={selected ? toneColor(theme, "accent", "mark") : colors.foregroundMuted} />
              <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: selected ? "600" : "400" }}>{pool.name}</Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{stats.pool.get(pool.id) ?? 0}</Text>
            </Pressable>;
          })}
        </View>
        {!pools.length ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("library.emptyPools")}</Text> : null}
      </View>

      {selectedPool ? <View style={card}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.title, fontWeight: "600" }}>{selectedPool.name}</Text>
          <Button theme={theme} label={t("library.rename")} icon="Pencil" size="sm" variant="secondary" disabled={busy}
            onPress={() => { setRenamingPool(selectedPool.id); setPoolRename(selectedPool.name); setConfirmPoolDelete(null); }} />
          <Button theme={theme} label={t("library.deletePool")} icon="Trash2" tone="danger" size="sm" variant="secondary" disabled={busy}
            onPress={() => { setConfirmPoolDelete(selectedPool.id); setRenamingPool(null); setLocalError(null); }} />
        </View>
        {renamingPool === selectedPool.id ? <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
          <InlineInput theme={theme} value={poolRename} onChangeText={setPoolRename} autoFocus minHeight={36} style={{ flexGrow: 1, flexShrink: 1, minWidth: 140, backgroundColor: colors.surface0 }} />
          <Button theme={theme} label={t("editor.save")} size="sm" disabled={!poolRename.trim() || busy}
            onPress={() => void apply({ type: "pool.update", id: selectedPool.id, name: poolRename.trim() }).then(ok => { if (ok) setRenamingPool(null); })} />
          <Button theme={theme} label={t("board.cancel")} size="sm" variant="ghost" onPress={() => setRenamingPool(null)} />
        </View> : null}
        {confirmPoolDelete === selectedPool.id ? <View style={{ gap: space.sm }}>
          <Banner theme={theme} tone="warning" message={deleteCount > 0
            ? t("taxonomyUi.poolDeleteWithTasks", { name: selectedPool.name, count: deleteCount })
            : t("taxonomyUi.poolDeleteEmpty", { name: selectedPool.name })} />
          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
            <Button theme={theme} label={t("board.cancel")} size="sm" onPress={() => setConfirmPoolDelete(null)} />
            <Button theme={theme} label={t("taxonomyUi.poolDeleteConfirm")} tone="danger" size="sm" busy={busy} onPress={() => void deletePool(selectedPool)} />
          </View>
        </View> : null}
        <View style={{ height: hairline, backgroundColor: colors.border }} />
        <View style={{ gap: space.sm }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Text style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{t("taxonomyUi.reposTitle")}</Text>
            <Spacer />
            {addableRepos.length ? <Button theme={theme} label={t("taxonomyUi.addRepo")} icon="Plus" size="sm" variant="secondary" disabled={busy} onPress={() => setAddRepoOpen(true)} /> : null}
          </View>
          <View style={{ gap: 0 }}>
            {(selectedPool.repoIds ?? []).map((repoId, index, all) => {
              const repo = repos.find(entry => entry.id === repoId);
              if (!repo) return null;
              return <BoundRepoRow key={repo.id} theme={theme} repo={repo} isDefault={index === 0} last={index === all.length - 1}
                disabled={busy} onSetDefault={() => setDefaultRepo(selectedPool, index)} onRemove={() => toggleRepo(selectedPool, repo.id)} />;
            })}
            {!(selectedPool.repoIds ?? []).length ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("library.repoNone")}</Text> : null}
          </View>
        </View>
      </View> : null}

      <ActionMenu theme={theme} title={t("taxonomyUi.addRepo")} open={addRepoOpen} onClose={() => setAddRepoOpen(false)}
        actions={selectedPool ? addableRepos.map(repo => ({
          key: repo.id, label: repo.name, icon: "Plus",
          onPress: () => { if (!busy) toggleRepo(selectedPool, repo.id); },
        })) : []} />
    </View>
  </WideSheet>;
}
