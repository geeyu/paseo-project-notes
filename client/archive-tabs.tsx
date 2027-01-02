import type { PluginTheme } from "@getpaseo/plugin";
import { View } from "react-native";
import type { BoardItem } from "../shared/board";
import { t } from "../shared/text";
import { Tabs } from "./kit";

export type ArchiveTab = "done" | "trash" | "log";

export const itemKey = (item: Pick<BoardItem, "projectId" | "id">) => `${item.projectId}:${item.id}`;

/** 已完成 / 回收站 / Space 归档记录 tabs of the archive view. */
export function ArchiveTabs({ theme, value, onChange, counts }: { theme: PluginTheme; value: ArchiveTab; onChange: (value: ArchiveTab) => void; counts?: Partial<Record<ArchiveTab, number>> }) {
  const options: Array<{ value: ArchiveTab; label: string; count?: number }> = [
    { value: "done", label: t("archive.tabDone"), count: counts?.done },
    { value: "trash", label: t("archive.tabTrash"), count: counts?.trash },
    ...(counts?.log ? [{ value: "log" as const, label: t("archive.tabLog"), count: counts.log }] : []),
  ];
  return <View testID="archive-tabs">
    <Tabs theme={theme} value={value} onChange={onChange} options={options} />
  </View>;
}
