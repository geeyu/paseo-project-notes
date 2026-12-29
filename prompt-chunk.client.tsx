import { createElement, useCallback, type ComponentType } from "react";
import type { PluginClientContext, PluginScreenProps } from "@getpaseo/plugin/client";
import type { ChunkExtras } from "./client/lazy-chunk";
import type { QuickStore } from "./client/quick-store";
import { followFullText } from "./client/full-translations";
import { PromptScreen, PromptPopover } from "./client/composer";

type PromptScreenServices = {
  quick?: QuickStore;
  setPromptCount?: (count: number, hostId?: string) => void;
};

type ConnectedPromptScreenProps = PluginScreenProps & {
  services?: PromptScreenServices;
  quickStore?: QuickStore;
  onPromptCountChange?: (count: number) => void;
};

function ConnectedPromptScreen(props: ConnectedPromptScreenProps) {
  const { services, quickStore, onPromptCountChange, ...rest } = props;
  const resolvedQuickStore = quickStore ?? services?.quick;
  const hostId = props.host?.id;
  const handlePromptCountChange = useCallback(
    (count: number) => {
      if (onPromptCountChange) onPromptCountChange(count);
      else services?.setPromptCount?.(count, hostId);
    },
    [onPromptCountChange, services, hostId],
  );
  return createElement(PromptScreen as unknown as ComponentType<Record<string, unknown>>, {
    ...rest,
    ...(resolvedQuickStore ? { quickStore: resolvedQuickStore } : {}),
    ...(onPromptCountChange || services ? { onPromptCountChange: handlePromptCountChange } : {}),
  });
}

// Paseo freezes exports before running the module body; keep the default hoisted.
export default function chunk() { return { api: 1, createSurfaces }; }

function createSurfaces(client: PluginClientContext, extras?: ChunkExtras) {
  followFullText(client.i18n, extras?.text);
  return { prompts: ConnectedPromptScreen, "prompt-popover": PromptPopover };
}
