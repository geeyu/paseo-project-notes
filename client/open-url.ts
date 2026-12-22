import * as PaseoClient from "@getpaseo/plugin/client";
import { Linking, Platform } from "react-native";

/**
 * Opens an external URL across Paseo desktop, web, and mobile:
 * uses Paseo's native `openExternalUrl` when the host runtime exports it,
 * and falls back to `window.open` (web/Electron) or `Linking.openURL` (native) when absent.
 */
export async function openExternalLink(url: string): Promise<void> {
  const hostOpen = (PaseoClient as { openExternalUrl?: (target: string) => Promise<void> }).openExternalUrl;
  if (typeof hostOpen === "function") {
    await hostOpen(url);
    return;
  }
  if (Platform?.OS === "web") {
    if (typeof window !== "undefined" && typeof window.open === "function") {
      window.open(url, "_blank", "noopener,noreferrer");
      return;
    }
  }
  await Linking.openURL(url);
}
