import { t } from "../shared/text";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import type { PluginTheme } from "@getpaseo/plugin";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { BoardItem } from "../shared/board";
import { effectiveItemPoolId } from "../shared/display-labels";
import { poolColorSchema, taxonomyOperationSchema, type Pool, type TaxonomyOperation } from "../shared/taxonomy";
import { ActionMenu, Badge, Banner, Button, IconButton, InlineInput, NO_WRAP_LABEL, Spacer, StatusDot, cardElevation, contrastForeground, control, errorMessage, fontSize, hairline, hoverable, hue, iconSize, radius, space, type Hue } from "./kit";
import { WideSheet } from "./wide-sheet";

export type PoolColor = Pool["color"];
const POOL_COLORS: readonly PoolColor[] = poolColorSchema.options;

/** Maps schema pool color token onto the kit vivid palette hue. */
export function poolColorHue(color: PoolColor | string | undefined): Hue {
  switch (color) {
    case "blue": return "blue";
    case "violet": return "violet";
    case "green": return "green";
    case "amber": return "amber";
    case "rose": return "pink";
    case "cyan": return "cyan";
    case "gray": return "gray";
    default: return "blue";
  }
}

/** One bound repository in a pool's ordered list: star makes it the default, up/down reorders, X unbinds it. */
function BoundRepoRow({ theme, repo, isDefault, canMoveUp, canMoveDown, last = false, compact = false, onSetDefault, onMove, onRemove, disabled }: {
  theme: PluginTheme; repo: { id: string; name: string; path?: string }; isDefault: boolean; canMoveUp: boolean; canMoveDown: boolean; last?: boolean; compact?: boolean;
  onSetDefault(): void; onMove(delta: -1 | 1): void; onRemove(): void; disabled: boolean;
}) {
  const { colors } = theme;
  return <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, paddingVertical: space.sm, paddingHorizontal: space.xs,
    borderBottomWidth: last ? 0 : hairline, borderBottomColor: colors.border }}>
    <IconButton theme={theme} icon="Star" size="sm" compact={compact} active={isDefault} tone={isDefault ? "warning" : undefined} label={isDefault ? t("library.repoDefault") : t("taxonomyUi.setDefaultRepo", { name: repo.name })}
      disabled={disabled} onPress={isDefault ? () => undefined : onSetDefault} />
    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, minWidth: 0 }}>
        <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>{repo.name}</Text>
        {isDefault ? <Badge theme={theme} label={t("library.repoDefault")} tone="warning" /> : null}
      </View>
      {repo.path ? <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{repo.path}</Text> : null}
    </View>
    {canMoveUp || canMoveDown ? <>
      <IconButton theme={theme} icon="ArrowUp" size="sm" compact={compact} label={t("taxonomyUi.moveUp")} disabled={disabled || !canMoveUp} onPress={() => onMove(-1)} />
      <IconButton theme={theme} icon="ArrowDown" size="sm" compact={compact} label={t("taxonomyUi.moveDown")} disabled={disabled || !canMoveDown} onPress={() => onMove(1)} />
    </> : null}
    <IconButton theme={theme} icon="X" size="sm" compact={compact} label={t("taxonomyUi.repoRemove", { name: repo.name })} disabled={disabled} onPress={onRemove} />
  </View>;
}

type TaxonomyManagerProps = {
  theme: PluginTheme; open: boolean; compact?: boolean; onClose: () => void;
  pools: readonly Pool[]; repos: readonly { id: string; name: string; path?: string }[];
  stats: { pool: Map<string, number>; totalPool?: Map<string, number> };
  /** All non-deleted board items so deleteCount includes Inbox tasks as well as todo/doing/done. */
  items?: readonly BoardItem[];
  /** Active (non-archived) design counts per pool so pool delete warnings reflect both tasks and designs. */
  designCounts?: ReadonlyMap<string, number>;
  apply(operation: TaxonomyOperation): Promise<boolean>;
  /** Optional fallback callback when server taxonomy schema does not yet expose `pool.move`. */
  onReorderPool?(poolId: string, delta: -1 | 1): void;
  error?: string | null; onDismiss?(): void;
};

/** Projects and the repositories they launch from. Includes color swatch picker, ordering, and accurate task counts (including Inbox). */
export function TaxonomyManager(props: TaxonomyManagerProps) {
  if (!props.open) return null;
  return <TaxonomyManagerContent {...props} />;
}

function TaxonomyManagerContent({ theme, open, compact, onClose, pools, repos, stats, items, designCounts, apply, onReorderPool, error, onDismiss }: TaxonomyManagerProps) {
  const { colors } = theme;
  const toast = useToast();
  const [selectedPoolId, setSelectedPoolId] = useState<string | null>(null);
  const [addingPool, setAddingPool] = useState(false);
  const [poolName, setPoolName] = useState("");
  const [newPoolColor, setNewPoolColor] = useState<PoolColor>("blue");
  const [renamingPool, setRenamingPool] = useState<string | null>(null);
  const [poolRename, setPoolRename] = useState("");
  const [addRepoOpen, setAddRepoOpen] = useState(false);
  const [confirmPoolDelete, setConfirmPoolDelete] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [localOrderIds, setLocalOrderIds] = useState<string[] | null>(null);

  // Order pools by local override (when reordered locally) or canonical `pool.order`.
  const orderedPools = useMemo(() => {
    const sorted = [...pools].sort((a, b) => a.order - b.order);
    if (!localOrderIds) return sorted;
    const rank = new Map(localOrderIds.map((id, idx) => [id, idx]));
    return sorted.sort((a, b) => (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER) || a.order - b.order);
  }, [pools, localOrderIds]);

  const selectedIndex = orderedPools.findIndex(pool => pool.id === (selectedPoolId ?? orderedPools[0]?.id));
  const selectedPool = selectedIndex >= 0 ? orderedPools[selectedIndex]! : null;

  // Project badge count: ALL non-deleted work items (inbox + todo + doing + done + legacy idea) canonically in each pool.
  const totalWorkByPool = useMemo(() => {
    if (items) {
      const map = new Map<string, number>();
      for (const item of items) {
        if (item.deletedAt !== null) continue;
        if (item.kind !== "task" && item.kind !== "idea") continue;
        const pid = effectiveItemPoolId(item);
        if (!pid) continue;
        map.set(pid, (map.get(pid) ?? 0) + 1);
      }
      return map;
    }
    return stats.totalPool ?? stats.pool;
  }, [items, stats.totalPool, stats.pool]);

  // Pre-delete blocking count aligned 100% with backend `checkPoolDeletable`:
  // only non-deleted, non-prompt, non-done items canonically belonging to the pool block deletion.
  const blockingWorkByPool = useMemo(() => {
    if (items) {
      const map = new Map<string, number>();
      for (const item of items) {
        if (item.deletedAt !== null || item.kind === "prompt" || item.status === "done") continue;
        const pid = effectiveItemPoolId(item);
        if (!pid) continue;
        map.set(pid, (map.get(pid) ?? 0) + 1);
      }
      return map;
    }
    return stats.totalPool ?? stats.pool;
  }, [items, stats.totalPool, stats.pool]);

  const submitPool = async () => {
    if (!poolName.trim() || busy) return;
    setLocalError(null);
    if (await apply({ type: "pool.create", name: poolName.trim(), color: newPoolColor })) {
      setPoolName("");
      setAddingPool(false);
    }
  };

  const setDefaultRepo = (pool: Pool, index: number) => {
    const ids = [...(pool.repoIds ?? [])];
    if (index <= 0 || index >= ids.length) return;
    const [picked] = ids.splice(index, 1);
    ids.unshift(picked!);
    void apply({ type: "pool.update", id: pool.id, repoIds: ids });
  };

  const moveRepo = (pool: Pool, index: number, delta: -1 | 1) => {
    const ids = [...(pool.repoIds ?? [])];
    const target = index + delta;
    if (target < 0 || target >= ids.length) return;
    const [picked] = ids.splice(index, 1);
    ids.splice(target, 0, picked!);
    void apply({ type: "pool.update", id: pool.id, repoIds: ids });
  };

  const toggleRepo = (pool: Pool, repoId: string) => {
    const ids = pool.repoIds ?? [];
    void apply({ type: "pool.update", id: pool.id, repoIds: ids.includes(repoId) ? ids.filter(id => id !== repoId) : [...ids, repoId] });
  };

  const movePool = async (pool: Pool, delta: -1 | 1) => {
    if (busy) return;
    const ids = orderedPools.map(entry => entry.id);
    const idx = ids.indexOf(pool.id);
    const target = idx + delta;
    if (idx < 0 || target < 0 || target >= ids.length) return;

    // If the shared schema supports `pool.move`, persist directly to taxonomy.json; otherwise update local/callback order cleanly.
    const parsedOp = taxonomyOperationSchema.safeParse({ type: "pool.move", id: pool.id, delta });
    if (parsedOp.success) {
      setBusy(true);
      setLocalError(null);
      try {
        const ok = await apply(parsedOp.data);
        if (ok) setLocalOrderIds(null);
      } catch (failure) {
        setLocalError(errorMessage(failure, t("taxonomyUi.actionFailed")));
      } finally {
        setBusy(false);
      }
      return;
    }

    const nextIds = [...ids];
    const [moved] = nextIds.splice(idx, 1);
    nextIds.splice(target, 0, moved!);
    setLocalOrderIds(nextIds);
    onReorderPool?.(pool.id, delta);
  };

  const deletePool = async (pool: Pool) => {
    const poolBlocking = (blockingWorkByPool.get(pool.id) ?? 0) + (designCounts?.get(pool.id) ?? 0);
    if (busy || poolBlocking > 0) return;
    setBusy(true); setLocalError(null);
    try {
      if (await apply({ type: "pool.delete", id: pool.id })) {
        setConfirmPoolDelete(null);
        setLocalOrderIds(current => current ? current.filter(id => id !== pool.id) : null);
        toast.show(t("taxonomyUi.poolDeleted"), { variant: "success" });
      }
    } catch (failure) { setLocalError(errorMessage(failure, t("taxonomyUi.actionFailed"))); }
    finally { setBusy(false); }
  };

  const message = localError ?? error ?? null;
  const card = [{ gap: space.md, padding: space.md, borderRadius: radius.lg, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }, cardElevation(theme)];
  const deleteCount = selectedPool
    ? (blockingWorkByPool.get(selectedPool.id) ?? 0) + (designCounts?.get(selectedPool.id) ?? 0)
    : 0;
  const showingDeleteConfirm = Boolean(selectedPool && confirmPoolDelete === selectedPool.id);
  const addableRepos = selectedPool ? repos.filter(repo => !(selectedPool.repoIds ?? []).includes(repo.id)) : [];

  const renderColorSwatches = (activeColor: PoolColor, onPick: (color: PoolColor) => void, prefix: string) => (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
      {POOL_COLORS.map(color => {
        const selected = color === activeColor;
        const swatch = hue(theme, poolColorHue(color), "solid");
        return <Pressable
          key={color}
          testID={`${prefix}-${color}`}
          accessibilityRole="button"
          accessibilityLabel={t("taxonomyUi.pickColor", { color })}
          accessibilityState={{ selected }}
          disabled={busy}
          onPress={() => onPick(color)}
          hitSlop={compact ? 8 : 4}
          style={state => {
            const { pressed, hovered } = hoverable(state);
            return {
              width: 30,
              height: 30,
              borderRadius: radius.full,
              alignItems: "center",
              justifyContent: "center",
              borderWidth: selected ? 2 : hairline,
              borderColor: selected || hovered ? colors.foreground : colors.border,
              backgroundColor: swatch,
              opacity: busy ? 0.5 : pressed ? 0.8 : 1,
            };
          }}
        >
          {selected ? <Icon name="Check" size={iconSize.md} color={contrastForeground(swatch)} /> : null}
        </Pressable>;
      })}
    </View>
  );

  return <WideSheet theme={theme} title={t("taxonomyUi.title")} open={open} compact={compact} onClose={onClose} maxWidth={860}>
    <View style={{ gap: space.md }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("taxonomyUi.manageHint")}</Text>
      {message && !showingDeleteConfirm ? <Banner theme={theme} tone="danger" message={message} onDismiss={() => { setLocalError(null); onDismiss?.(); }} /> : null}

      <View style={{ gap: space.sm }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Text style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{t("taxonomyUi.poolsTitle")} ({orderedPools.length})</Text>
          <Spacer />
          <Button theme={theme} label={t("taxonomyUi.newPool")} icon="Plus" size="sm" compact={compact} variant="secondary" onPress={() => setAddingPool(value => !value)} />
        </View>
        {addingPool ? <View style={{ gap: space.sm, padding: space.sm + 2, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
            <InlineInput theme={theme} value={poolName} onChangeText={setPoolName} autoFocus placeholder={t("taxonomyUi.poolName")} onSubmitEditing={() => void submitPool()} minHeight={compact ? control.compactMd : 36} style={{ flexGrow: 1, flexShrink: 1, minWidth: 140, backgroundColor: colors.surface0 }} />
            <Button theme={theme} label={t("taxonomyUi.createPool")} icon="Plus" size="sm" compact={compact} variant="primary" disabled={!poolName.trim() || busy} onPress={() => void submitPool()} />
            <Button theme={theme} label={t("board.cancel")} size="sm" compact={compact} variant="ghost" onPress={() => { setAddingPool(false); setPoolName(""); }} />
          </View>
          {renderColorSwatches(newPoolColor, setNewPoolColor, "new-pool-color")}
        </View> : null}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2 }}>
          {orderedPools.map(pool => {
            const selected = selectedPool?.id === pool.id;
            const poolHue = poolColorHue(pool.color);
            const pillHeight = compact ? control.compactSm : control.md;
            return <Pressable key={pool.id} accessibilityRole="button" accessibilityLabel={pool.name} accessibilityState={{ selected }}
              hitSlop={compact ? { top: 6, bottom: 6 } : undefined}
              onPress={() => { setSelectedPoolId(pool.id); setConfirmPoolDelete(null); setLocalError(null); onDismiss?.(); }}
              style={state => {
                const { pressed, hovered } = hoverable(state);
                return { flexDirection: "row", alignItems: "center", flexShrink: 0, gap: space.xs + 2, minHeight: pillHeight, paddingHorizontal: space.sm + 2, borderRadius: radius.full,
                  borderWidth: hairline, borderColor: selected ? hue(theme, poolHue, "line") : hovered ? colors.foregroundMuted : colors.border,
                  backgroundColor: selected ? hue(theme, poolHue, "soft") : pressed || hovered ? colors.surface2 : colors.surface0 };
              }}>
              <StatusDot theme={theme} tone={poolHue} size={8} />
              <Text style={{ ...NO_WRAP_LABEL, color: colors.foreground, fontSize: fontSize.small, fontWeight: selected ? "600" : "400" }}>{pool.name}</Text>
              <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{totalWorkByPool.get(pool.id) ?? 0}</Text>
            </Pressable>;
          })}
        </View>
        {!orderedPools.length ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("library.emptyPools")}</Text> : null}
      </View>

      {selectedPool ? <View style={card}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
          <StatusDot theme={theme} tone={poolColorHue(selectedPool.color)} size={12} />
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 120, color: colors.foreground, fontSize: fontSize.title, fontWeight: "600" }}>{selectedPool.name}</Text>
          {orderedPools.length > 1 ? <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
            <IconButton theme={theme} testID="pool-move-up" icon="ArrowUp" size="sm" compact={compact} label={t("taxonomyUi.movePoolUp", { name: selectedPool.name })}
              disabled={busy || selectedIndex <= 0} onPress={() => void movePool(selectedPool, -1)} />
            <IconButton theme={theme} testID="pool-move-down" icon="ArrowDown" size="sm" compact={compact} label={t("taxonomyUi.movePoolDown", { name: selectedPool.name })}
              disabled={busy || selectedIndex >= orderedPools.length - 1} onPress={() => void movePool(selectedPool, 1)} />
          </View> : null}
          <Button theme={theme} label={t("library.rename")} icon="Pencil" size="sm" compact={compact} variant="secondary" disabled={busy}
            onPress={() => { setRenamingPool(selectedPool.id); setPoolRename(selectedPool.name); setConfirmPoolDelete(null); }} />
          <Button theme={theme} label={t("library.deletePool")} icon="Trash2" tone="danger" size="sm" compact={compact} variant="secondary" disabled={busy}
            onPress={() => { setConfirmPoolDelete(selectedPool.id); setRenamingPool(null); setLocalError(null); onDismiss?.(); }} />
        </View>

        {renamingPool === selectedPool.id ? <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
          <InlineInput theme={theme} value={poolRename} onChangeText={setPoolRename} autoFocus minHeight={compact ? control.compactMd : 36} style={{ flexGrow: 1, flexShrink: 1, minWidth: 140, backgroundColor: colors.surface0 }} />
          <Button theme={theme} label={t("editor.save")} size="sm" compact={compact} variant="primary" disabled={!poolRename.trim() || busy}
            onPress={() => void apply({ type: "pool.update", id: selectedPool.id, name: poolRename.trim() }).then(ok => { if (ok) setRenamingPool(null); })} />
          <Button theme={theme} label={t("board.cancel")} size="sm" compact={compact} variant="ghost" onPress={() => setRenamingPool(null)} />
        </View> : null}

        {confirmPoolDelete === selectedPool.id ? <View style={{ gap: space.sm }}>
          <Banner theme={theme} tone="warning" message={deleteCount > 0
            ? t("taxonomyUi.poolDeleteWithTasks", { name: selectedPool.name, count: deleteCount })
            : t("taxonomyUi.poolDeleteEmpty", { name: selectedPool.name })} />
          {message ? <Banner theme={theme} tone="danger" message={message} onDismiss={() => { setLocalError(null); onDismiss?.(); }} /> : null}
          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
            <Button theme={theme} label={t("board.cancel")} size="sm" compact={compact} onPress={() => { setConfirmPoolDelete(null); setLocalError(null); onDismiss?.(); }} />
            <Button theme={theme} label={t("taxonomyUi.poolDeleteConfirm")} tone="danger" size="sm" compact={compact} busy={busy} disabled={busy || deleteCount > 0} onPress={() => void deletePool(selectedPool)} />
          </View>
        </View> : null}

        {/* Color swatch picker */}
        <View style={{ gap: space.xs + 2 }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("taxonomyUi.colorTitle")}</Text>
          {renderColorSwatches(selectedPool.color, color => {
            if (color !== selectedPool.color && !busy) void apply({ type: "pool.update", id: selectedPool.id, color });
          }, "pool-color")}
        </View>

        <View style={{ height: hairline, backgroundColor: colors.border }} />

        <View style={{ gap: space.sm }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Text style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{t("taxonomyUi.reposTitle")}</Text>
            <Spacer />
            {addableRepos.length ? <Button theme={theme} label={t("taxonomyUi.addRepo")} icon="Plus" size="sm" compact={compact} variant="secondary" disabled={busy} onPress={() => setAddRepoOpen(true)} /> : null}
          </View>
          <View style={{ gap: 0 }}>
            {(selectedPool.repoIds ?? []).map((repoId, index, all) => {
              const repo = repos.find(entry => entry.id === repoId);
              if (!repo) return null;
              return <BoundRepoRow key={repo.id} theme={theme} repo={repo} isDefault={index === 0} compact={compact}
                canMoveUp={index > 0} canMoveDown={index < all.length - 1} last={index === all.length - 1}
                disabled={busy} onSetDefault={() => setDefaultRepo(selectedPool, index)}
                onMove={delta => moveRepo(selectedPool, index, delta)}
                onRemove={() => toggleRepo(selectedPool, repo.id)} />;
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
