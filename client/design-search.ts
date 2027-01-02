import { sanitizeDesignLabel, sanitizeDisplayTitle } from "../shared/display-labels";
import type { DesignLibraryEntryView } from "../shared/report-schema";
import { t } from "../shared/text";

export function designDisplayTitle(design: Pick<DesignLibraryEntryView, "title" | "slug" | "key">): string {
  return sanitizeDesignLabel({ title: design.title, slug: design.slug, key: design.key }, t("designs.cardUntitled"));
}

export function designMatchesSearch(design: DesignLibraryEntryView, needle: string, poolName: string): boolean {
  if (!needle) return true;
  return [
    designDisplayTitle(design),
    design.summary ?? "",
    poolName,
    sanitizeDisplayTitle(design.poolName) ?? "",
    sanitizeDisplayTitle(design.noteTitle) ?? "",
    ...(design.artboards ?? []),
    ...(design.stageTitles ?? []),
  ].join(" ").toLowerCase().includes(needle);
}
