import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useQuery } from "@tanstack/react-query";
import { Platform, Pressable, Text, View } from "react-native";
import { t } from "../shared/text";
import { designLibraryArtboardRpc } from "../shared/report-rpc";
import type { DesignArtboardRef, DesignLibraryEntryView } from "../shared/report";
import { Button, EmptyState, IconButton, Skeleton, fontSize, hairline, radius, relativeTime, space, toneColor } from "./kit";
import { designChip } from "./designs-dialogs";

type Translate = typeof t;

export interface DesignFolderItem {
  key: string;
  title: string;
  note: string;
  designs: DesignLibraryEntryView[];
  updatedAt: string;
}

function commentCountOf(design: DesignLibraryEntryView): number {
  return design.commentCount ?? design.comments?.length ?? 0;
}

function designIdOf(design: DesignLibraryEntryView): string {
  return `${design.key}/${design.slug}`;
}

/** The first artboard rendered read-only inside a sandboxed iframe, scaled down to a card thumbnail. */
export function DesignThumb({ theme, design }: { theme: PluginTheme; design: DesignLibraryEntryView }) {
  const { colors } = theme;
  const loadArtboard = useRpc(designLibraryArtboardRpc);
  const first: DesignArtboardRef | null = design.artboardRefs[0] ?? null;
  const query = useQuery({
    queryKey: ["project-notes", "design-library", "artboard", design.key, design.slug, "thumb", first?.file],
    enabled: Platform?.OS === "web" && first !== null,
    retry: false,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    queryFn: () => loadArtboard({ key: design.key, slug: design.slug, file: first!.file }),
  });
  const html = query.data?.html ?? null;
  const width = query.data?.width ?? first?.width ?? 1440;
  if (Platform?.OS === "web" && html !== null) {
    return <View style={{ aspectRatio: 16 / 10, overflow: "hidden", backgroundColor: colors.surface2, pointerEvents: "none" } as never}>
      <div style={{ width: "100%", height: "100%", overflow: "hidden", position: "relative" }}>
        <iframe
          title={t("designLibrary.thumbIframe", { title: design.title })}
          sandbox="allow-scripts"
          srcDoc={html}
          style={{ border: 0, width, height: 900, transform: "scale(0.24)", transformOrigin: "top left", pointerEvents: "none", background: "#fff" }}
          tabIndex={-1}
          aria-hidden="true"
        />
      </div>
    </View>;
  }
  return <View style={{ aspectRatio: 16 / 10, backgroundColor: colors.surface2, padding: space.md, gap: 7 }}>
    <View style={{ height: 10, width: "60%", borderRadius: 5, backgroundColor: colors.border }} />
    <View style={{ height: 10, width: "40%", borderRadius: 5, backgroundColor: colors.border }} />
    <View style={{ flexDirection: "row", gap: 6, marginTop: 2 }}>
      {[0, 1, 2].map(index => <View key={index} style={{ flex: 1, height: 40, borderRadius: 6, borderWidth: hairline, borderColor: index === 0 ? colors.accent : colors.border, backgroundColor: index === 0 ? toneColor(theme, "accent", "soft") : colors.surface1 }} />)}
    </View>
  </View>;
}

function folderStats(item: DesignFolderItem) {
  return {
    artboards: item.designs.reduce((sum, design) => sum + (design.artboardRefs ?? []).length, 0),
    groups: new Set(item.designs.flatMap(design => (design.artboardRefs ?? []).map(artboard => artboard.group).filter((value): value is string => Boolean(value)))).size,
    note: item.note || item.designs.find(design => design.folderNote)?.folderNote || "",
    pendingCount: item.designs.filter(design => design.lifecycleState === "in_review" || design.lifecycleState === "revising").length,
    archivedFolders: item.designs.filter(design => design.archived).length,
  };
}

export function DesignFolderRow({ theme, t: labelFor, item, onOpenFolder, onEditFolder, onNewDesign }: {
  theme: PluginTheme; t: Translate; item: DesignFolderItem;
  onOpenFolder(key: string): void;
  onEditFolder(folder: { key: string; title: string; note: string }): void;
  onNewDesign(folderKey: string): void;
}) {
  const colors = theme.colors;
  const stats = folderStats(item);
  return <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1, paddingLeft: space.sm, paddingRight: space.xs, paddingVertical: space.xs }}>
    <Pressable accessibilityRole="button" accessibilityLabel={labelFor("designLibrary.openFolder", { title: item.title })} onPress={() => onOpenFolder(item.key)}
      style={({ pressed }) => ({ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: 4, opacity: pressed ? 0.8 : 1 })}>
      <Icon name="Folder" size={18} color={colors.accent} />
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{item.title}</Text>
        <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
          {[labelFor("designLibrary.folderCount", { designs: item.designs.length, artboards: stats.artboards, groups: stats.groups }), relativeTime(item.updatedAt)].join(" · ")}
        </Text>
      </View>
      <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} />
    </Pressable>
    <IconButton theme={theme} icon="Pencil" label={labelFor("designLibrary.editFolder")} size="sm" onPress={() => onEditFolder({ key: item.key, title: item.title, note: stats.note })} />
    <IconButton theme={theme} icon="Plus" label={labelFor("designLibrary.newDesign")} size="sm" onPress={() => onNewDesign(item.key)} />
  </View>;
}

export function DesignFolderCard({ theme, t: labelFor, item, narrow, onOpenFolder, onEditFolder, onNewDesign }: {
  theme: PluginTheme; t: Translate; item: DesignFolderItem; narrow: boolean;
  onOpenFolder(key: string): void;
  onEditFolder(folder: { key: string; title: string; note: string }): void;
  onNewDesign(folderKey: string): void;
}) {
  const colors = theme.colors;
  const stats = folderStats(item);
  return <View style={{ flexGrow: 1, flexBasis: narrow ? "100%" : 280, minWidth: narrow ? "100%" : 240, maxWidth: narrow ? "100%" : 360,
      borderRadius: radius.lg, overflow: "hidden", backgroundColor: colors.surface1, borderWidth: hairline, borderColor: colors.border }}>
    <Pressable accessibilityRole="button" accessibilityLabel={labelFor("designLibrary.openFolder", { title: item.title })}
      onPress={() => onOpenFolder(item.key)}
      style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => ({ opacity: pressed ? 0.85 : 1, ...(hovered ? { borderColor: colors.accent } : {}) })}>
      <View style={{ aspectRatio: 16 / 10, backgroundColor: toneColor(theme, "accent", "soft"), alignItems: "center", justifyContent: "center", gap: 8 }}>
        <Icon name="Folder" size={40} color={colors.accent} />
        <Text numberOfLines={1} style={{ maxWidth: "80%", color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{item.title}</Text>
      </View>
      <View style={{ paddingHorizontal: space.md, paddingTop: space.sm, gap: 4 }}>
        <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
          {labelFor("designLibrary.folderSummary", { designs: item.designs.length, pending: stats.pendingCount, archived: stats.archivedFolders })}
        </Text>
        <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
          {labelFor("designLibrary.folderCount", { designs: item.designs.length, artboards: stats.artboards, groups: stats.groups })}
        </Text>
        {stats.note ? <Text numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{stats.note}</Text> : null}
        <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{relativeTime(item.updatedAt)}</Text>
      </View>
    </Pressable>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: space.sm, paddingVertical: space.xs }}>
      <Button theme={theme} label={labelFor("designLibrary.editFolder")} icon="Pencil" size="sm" variant="ghost" onPress={() => onEditFolder({ key: item.key, title: item.title, note: stats.note })} />
      <Button theme={theme} label={labelFor("designLibrary.newDesign")} icon="Plus" size="sm" variant="ghost" onPress={() => onNewDesign(item.key)} />
    </View>
  </View>;
}

export function DesignRecentBlock({ theme, t: labelFor, recent, onOpenDesign }: {
  theme: PluginTheme; t: Translate; recent: DesignLibraryEntryView[]; onOpenDesign(design: DesignLibraryEntryView): void;
}) {
  const colors = theme.colors;
  if (recent.length === 0) return null;
  return <View style={{ gap: space.sm }}>
    <Text style={{ color: colors.foreground, fontSize: fontSize.title, fontWeight: "700" }}>{labelFor("designLibrary.recentDesigns")}</Text>
    <View style={{ gap: space.xs }}>
      {recent.map(design => {
        const artboards = (design.artboardRefs ?? []).length;
        return <Pressable key={designIdOf(design)} accessibilityRole="button" accessibilityLabel={labelFor("designLibrary.openWhiteboard", { title: design.title })}
          onPress={() => onOpenDesign(design)}
          style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 52, paddingHorizontal: space.md, paddingVertical: space.sm,
            borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: pressed ? colors.surface2 : colors.surface1 })}>
          <View style={{ width: 34, height: 34, borderRadius: radius.md, alignItems: "center", justifyContent: "center", backgroundColor: toneColor(theme, "accent", "soft") }}>
            <Icon name="Palette" size={17} color={colors.accent} />
          </View>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{design.title}</Text>
              {designChip(theme, labelFor, design)}
            </View>
            <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
              {[design.folderTitle ?? design.key, labelFor("designLibrary.artboardCount", { count: artboards }), relativeTime(design.updatedAt ?? design.createdAt ?? "")].join(" · ")}
            </Text>
          </View>
          <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} />
        </Pressable>;
      })}
    </View>
  </View>;
}

export function DesignFolderCards({ theme, t: labelFor, pending, visibleFolders, designsCount, narrow, emptyFoldersOpen, onToggleEmptyFolders, onOpenFolder, onEditFolder, onNewDesign }: {
  theme: PluginTheme; t: Translate; pending: boolean; visibleFolders: DesignFolderItem[]; designsCount: number; narrow: boolean;
  emptyFoldersOpen: boolean;
  onToggleEmptyFolders(): void;
  onOpenFolder(key: string): void;
  onEditFolder(folder: { key: string; title: string; note: string }): void;
  onNewDesign(folderKey: string): void;
}) {
  const colors = theme.colors;
  if (pending) return <Skeleton theme={theme} rows={4} />;
  if (visibleFolders.length === 0) return <EmptyState theme={theme} icon="Folder" tone="neutral"
    title={designsCount ? labelFor("designLibrary.emptyFilteredTitle") : labelFor("designLibrary.emptyTitle")}
    message={designsCount ? labelFor("designLibrary.emptyFilteredMessage") : labelFor("designLibrary.emptyMessage")} />;
  const nonEmpty = visibleFolders.filter(item => item.designs.length > 0);
  const empty = visibleFolders.filter(item => item.designs.length === 0);
  const row = (item: DesignFolderItem) => <DesignFolderRow key={item.key} theme={theme} t={labelFor} item={item} onOpenFolder={onOpenFolder} onEditFolder={onEditFolder} onNewDesign={onNewDesign} />;
  const card = (item: DesignFolderItem) => <DesignFolderCard key={item.key} theme={theme} t={labelFor} item={item} narrow={narrow} onOpenFolder={onOpenFolder} onEditFolder={onEditFolder} onNewDesign={onNewDesign} />;
  return <View style={{ gap: space.lg }}>
    {nonEmpty.length > 0 ? <View style={{ gap: space.sm }}>
      <Text style={{ color: colors.foreground, fontSize: fontSize.title, fontWeight: "700" }}>{labelFor("designLibrary.groupByProject")}</Text>
      {narrow ? <View style={{ gap: space.xs }}>{nonEmpty.map(row)}</View> : <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 22 }}>{nonEmpty.map(card)}</View>}
    </View> : null}
    {empty.length > 0 ? <View style={{ gap: space.sm }}>
      <Pressable accessibilityRole="button" accessibilityLabel={labelFor("designLibrary.emptyFolders", { count: empty.length })} onPress={onToggleEmptyFolders}
        style={{ flexDirection: "row", alignItems: "center", gap: space.xs, alignSelf: "flex-start", minHeight: 32 }}>
        <Icon name={emptyFoldersOpen ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} />
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, fontWeight: "600" }}>{labelFor("designLibrary.emptyFolders", { count: empty.length })}</Text>
      </Pressable>
      {emptyFoldersOpen ? <View style={{ gap: space.xs }}>{empty.map(item => narrow ? row(item) : card(item))}</View> : null}
    </View> : null}
  </View>;
}

export function DesignCards({ theme, t: labelFor, pending, visible, designsCount, narrow, busy, poolName, onOpenDesign, onRename, onExport, onComments, onClean }: {
  theme: PluginTheme; t: Translate;
  pending: boolean; visible: DesignLibraryEntryView[]; designsCount: number; narrow: boolean;
  busy: string | null; poolName: ReadonlyMap<string, string>;
  onOpenDesign(design: DesignLibraryEntryView): void;
  onRename(design: DesignLibraryEntryView): void;
  onExport(design: DesignLibraryEntryView): void;
  onComments(design: DesignLibraryEntryView): void;
  onClean(design: DesignLibraryEntryView): void;
}) {
  const colors = theme.colors;
  if (pending) return <Skeleton theme={theme} rows={4} />;
  if (visible.length === 0) return <EmptyState theme={theme} icon="PenTool" tone="neutral"
    title={designsCount ? labelFor("designLibrary.emptyFilteredTitle") : labelFor("designLibrary.emptyTitle")}
    message={designsCount ? labelFor("designLibrary.emptyFilteredMessage") : labelFor("designLibrary.emptyMessage")} />;
  return <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 22 }}>
    {visible.map(design => {
      const id = designIdOf(design);
      const exporting = busy === `export:${id}`, cleaning = busy === `clean:${id}`;
      const comments = commentCountOf(design);
      const pool = design.poolId ? poolName.get(design.poolId) ?? design.poolId : null;
      const groups = new Set((design.artboardRefs ?? []).map(item => item.group).filter((value): value is string => Boolean(value)));
      const artboards = (design.artboardRefs ?? []).length;
      const subtitle = [labelFor("designLibrary.cardMeta", { stages: Math.max(groups.size, artboards > 0 ? 1 : 0), artboards, reports: design.reportCount ?? 0 }), pool, design.noteTitle ?? labelFor("designLibrary.noNote")].filter(Boolean).join(" · ");
      return <View key={id} style={{ flexGrow: 1, flexBasis: narrow ? "100%" : 280, minWidth: narrow ? "100%" : 240, maxWidth: narrow ? "100%" : 360,
          borderRadius: radius.lg, overflow: "hidden", backgroundColor: colors.surface1, borderWidth: hairline, borderColor: colors.border, opacity: design.archived ? 0.9 : 1 }}>
        <Pressable accessibilityRole="button" accessibilityLabel={labelFor("designLibrary.openWhiteboard", { title: design.title })}
          onPress={() => onOpenDesign(design)}
          style={({ hovered }: { pressed: boolean; hovered?: boolean }) => ({ backgroundColor: hovered ? toneColor(theme, "accent", "soft") : "transparent" })}>
          <DesignThumb theme={theme} design={design} />
          <View style={{ paddingHorizontal: space.md, paddingTop: space.sm, paddingBottom: space.xs, gap: 4 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{design.title}</Text>
              {designChip(theme, labelFor, design)}
            </View>
            <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{subtitle}</Text>
            <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{design.commit
              ? labelFor("designLibrary.commitTime", { commit: design.commit.slice(0, 7), time: design.createdAt ? relativeTime(design.createdAt) : "" })
              : labelFor("designLibrary.noCommit")}</Text>
          </View>
        </Pressable>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 4, paddingHorizontal: space.sm, paddingBottom: space.sm }}>
          <Button theme={theme} label={labelFor("designLibrary.renameDesign")} icon="Pencil" size="sm" variant="ghost" disabled={busy !== null} onPress={() => onRename(design)} />
          <Button theme={theme} label={exporting ? labelFor("designLibrary.exporting") : labelFor("designLibrary.exportHtml")} icon="FileDown" size="sm" variant="ghost" busy={exporting} disabled={busy !== null} onPress={() => onExport(design)} />
          {comments > 0 ? <Button theme={theme} label={labelFor("designLibrary.commentsButton", { count: comments })} icon="MessageSquareText" size="sm" variant="ghost" onPress={() => onComments(design)} /> : null}
          <Button theme={theme} label={cleaning ? labelFor("designLibrary.cleaning") : labelFor("designLibrary.clean")} icon="Trash2" size="sm" variant="ghost" tone="danger" disabled={busy !== null} onPress={() => onClean(design)} />
        </View>
      </View>;
    })}
  </View>;
}
