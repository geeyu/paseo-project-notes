import { openExternalUrl } from "./platform/capabilities";

/**
 * Opens an external URL across Paseo desktop, web, and mobile via `client/platform/capabilities`.
 */
export async function openExternalLink(url: string): Promise<void> {
  await openExternalUrl(url);
}
