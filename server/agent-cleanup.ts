export interface AnalyzeAgentRequest {
  cwd: string;
  background: true;
  autoArchive: true;
  config: {
    provider: string;
    modeId?: string;
    thinkingOptionId?: string;
    toolPolicy?: { preapproved: never[]; unmatched: "deny" };
  };
  outputSchema: Record<string, unknown>;
  prompt: string;
}

export interface AnalyzeAgentHandle {
  waitForFinish(timeoutMs?: number): Promise<{ status?: string; lastMessage?: string | null; error?: string | null }>;
  cancel?(): Promise<unknown> | unknown;
  stop?(): Promise<unknown> | unknown;
  archive?(): Promise<unknown> | unknown;
  close?(): Promise<unknown> | unknown;
  detach?(): Promise<unknown> | unknown;
}

/** Best-effort cancellation / archival of a timed-out or abandoned background analysis agent. */
export async function cleanupBackgroundAgent(handle: AnalyzeAgentHandle | null | undefined): Promise<void> {
  if (!handle) return;
  try {
    if (typeof handle.cancel === "function") {
      await Promise.resolve(handle.cancel()).catch(() => undefined);
    } else if (typeof handle.stop === "function") {
      await Promise.resolve(handle.stop()).catch(() => undefined);
    }
    if (typeof handle.archive === "function") {
      await Promise.resolve(handle.archive()).catch(() => undefined);
    } else if (typeof handle.close === "function") {
      await Promise.resolve(handle.close()).catch(() => undefined);
    } else if (typeof handle.detach === "function") {
      await Promise.resolve(handle.detach()).catch(() => undefined);
    }
  } catch {
    /* best-effort cleanup */
  }
}
