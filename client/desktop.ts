/**
 * The desktop app's preload bridge, as far as attachments need it: a pasted file's on-disk path and the native file
 * picker. A browser only has the first as a fallback (and usually not even that), so every reader treats it as optional.
 */
import { t } from "../shared/text";

interface DesktopBridge {
  webUtils?: { getPathForFile?: (file: File) => string };
  dialog?: { open?: (options: unknown) => Promise<unknown> };
}

function bridge(): DesktopBridge | null {
  if (typeof window === "undefined") return null;
  const value = (window as { paseoDesktop?: unknown }).paseoDesktop;
  return value && typeof value === "object" ? value as DesktopBridge : null;
}

/** The on-disk path behind a pasted or dropped file; empty when nothing gives one (a plain browser). */
export function pathOfFile(file: File): string {
  const path = bridge()?.webUtils?.getPathForFile?.(file);
  if (typeof path === "string" && path.trim()) return path.trim();
  // Older Electron builds exposed the path on the File itself.
  const legacy = (file as File & { path?: unknown }).path;
  return typeof legacy === "string" ? legacy.trim() : "";
}

/** Whether the host has a native file dialog at all: the phone app and a plain browser have none, so no attach button. */
export function canPickFiles(): boolean {
  return Boolean(bridge()?.dialog?.open);
}

/** Paths picked in the native dialog; empty when cancelled or when the host has no desktop bridge. */
export async function pickFiles(): Promise<string[]> {
  const open = bridge()?.dialog?.open;
  if (!open) return [];
  const result = await open({ title: t("editor.attach"), properties: ["openFile", "multiSelections"] });
  const paths = Array.isArray(result) ? result : (result as { filePaths?: unknown } | null)?.filePaths;
  return Array.isArray(paths) ? paths.filter((value): value is string => typeof value === "string" && value.trim() !== "") : [];
}
