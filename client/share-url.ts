import { copyText } from "@getpaseo/plugin/client/ui";
import {
  formatShareUrl,
  isShareHostUsable,
  type ShareHostCandidate,
  type ShareHostConfig,
} from "../shared/report-schema";
import { copyTextToClipboard, readWebLocationHostname } from "./platform/capabilities";

/**
 * Share links reuse the configured address mode. The legacy single-arg form still rewrites a remote web host,
 * but never an internal hostname such as `app` or `file`.
 */
export function displayShareUrl(rawUrl: string, config?: ShareHostConfig, candidates: readonly ShareHostCandidate[] = []): string {
  if (config) return formatShareUrl(rawUrl, config, candidates);
  const hostname = readWebLocationHostname();
  if (!hostname || hostname === "localhost" || hostname === "127.0.0.1" || !isShareHostUsable(hostname)) return rawUrl;
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return rawUrl;
    url.hostname = hostname;
    return url.toString();
  } catch {
    return rawUrl;
  }
}

/** Copies a share link via Paseo's clipboard helper with a Web Clipboard API fallback. */
export async function copyShareUrl(url: string): Promise<boolean> {
  return copyTextToClipboard(url, typeof copyText === "function" ? copyText : undefined);
}
