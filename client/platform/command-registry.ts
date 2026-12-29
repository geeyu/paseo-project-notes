import { useEffect } from "react";
import type { KeyScopeEvent } from "./key-scope";

export type CommandScope = "global" | "board" | "detail" | "canvas";

export interface CommandShortcut {
  key: string;
  meta?: boolean;
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
  /** Optional human-friendly key hint (e.g. `"/"`, `"⌘K"`). */
  label?: string;
}

export interface CommandDescriptor {
  id: string;
  title: string;
  group?: string;
  icon?: string;
  keywords?: readonly string[];
  scope?: CommandScope;
  shortcut?: CommandShortcut | readonly CommandShortcut[];
  when?: () => boolean;
  execute: () => void | Promise<void>;
}

export interface CommandRegistry {
  register(command: CommandDescriptor): () => void;
  registerMany(commands: readonly CommandDescriptor[]): () => void;
  get(id: string): CommandDescriptor | undefined;
  list(options?: { scope?: CommandScope; includeDisabled?: boolean }): CommandDescriptor[];
  execute(id: string): boolean;
  matchShortcut(
    event: Pick<KeyScopeEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
    scope?: CommandScope,
  ): CommandDescriptor | null;
  subscribe(listener: () => void): () => void;
  clear(): void;
}

function normalizeShortcuts(shortcut: CommandDescriptor["shortcut"]): readonly CommandShortcut[] {
  if (!shortcut) return [];
  return Array.isArray(shortcut) ? (shortcut as readonly CommandShortcut[]) : [shortcut as CommandShortcut];
}

function matchesShortcutKey(
  event: Pick<KeyScopeEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  shortcut: CommandShortcut,
): boolean {
  const expectedKey = shortcut.key.length === 1 ? shortcut.key.toLowerCase() : shortcut.key;
  const actualKey = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  if (actualKey !== expectedKey) return false;
  if (Boolean(shortcut.meta) !== Boolean(event.metaKey)) return false;
  if (Boolean(shortcut.ctrl) !== Boolean(event.ctrlKey)) return false;
  if (Boolean(shortcut.alt) !== Boolean(event.altKey)) return false;
  if (shortcut.shift !== undefined && Boolean(shortcut.shift) !== Boolean(event.shiftKey)) return false;
  return true;
}

/** Formats a typed shortcut descriptor into a concise display hint. */
export function formatShortcutLabel(shortcut: CommandShortcut): string {
  if (shortcut.label) return shortcut.label;
  const parts: string[] = [];
  if (shortcut.meta) parts.push("⌘");
  if (shortcut.ctrl) parts.push("Ctrl");
  if (shortcut.alt) parts.push("Alt");
  if (shortcut.shift) parts.push("Shift");
  const key = shortcut.key === "Escape"
    ? "Esc"
    : shortcut.key === "ArrowDown"
      ? "↓"
      : shortcut.key === "ArrowUp"
        ? "↑"
        : shortcut.key.length === 1
          ? shortcut.key.toUpperCase()
          : shortcut.key;
  parts.push(key);
  return parts.join(parts.length > 1 && parts[0] === "⌘" ? "" : "+");
}

/** Creates an isolated typed command registry unifying keyboard shortcuts and command palette actions. */
export function createCommandRegistry(): CommandRegistry {
  const commands = new Map<string, CommandDescriptor>();
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Isolate subscriber errors.
      }
    }
  };

  return {
    register(command) {
      commands.set(command.id, command);
      emit();
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        if (commands.get(command.id) === command) {
          commands.delete(command.id);
          emit();
        }
      };
    },
    registerMany(list) {
      const cleanups = list.map(command => this.register(command));
      return () => {
        for (const off of cleanups.reverse()) off();
      };
    },
    get(id) {
      return commands.get(id);
    },
    list(options) {
      const out: CommandDescriptor[] = [];
      for (const cmd of commands.values()) {
        if (options?.scope && cmd.scope && cmd.scope !== "global" && cmd.scope !== options.scope) continue;
        if (!options?.includeDisabled && cmd.when && !cmd.when()) continue;
        out.push(cmd);
      }
      return out;
    },
    execute(id) {
      const cmd = commands.get(id);
      if (!cmd) return false;
      if (cmd.when && !cmd.when()) return false;
      void cmd.execute();
      return true;
    },
    matchShortcut(event, scope) {
      for (const cmd of commands.values()) {
        if (scope && cmd.scope && cmd.scope !== "global" && cmd.scope !== scope) continue;
        if (cmd.when && !cmd.when()) continue;
        const shortcuts = normalizeShortcuts(cmd.shortcut);
        if (shortcuts.some(shortcut => matchesShortcutKey(event, shortcut))) {
          return cmd;
        }
      }
      return null;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    clear() {
      if (commands.size === 0) return;
      commands.clear();
      emit();
    },
  };
}

const REGISTRY_SLOT = "__paseoProjectNotesCommandRegistryV1";

/** Returns the shared plugin-wide command registry singleton. */
export function getPluginCommandRegistry(): CommandRegistry {
  const g = globalThis as typeof globalThis & { [REGISTRY_SLOT]?: CommandRegistry };
  if (!g[REGISTRY_SLOT]) {
    g[REGISTRY_SLOT] = createCommandRegistry();
  }
  return g[REGISTRY_SLOT]!;
}

/** Registers a list of command descriptors for the lifetime of a component mount. */
export function useCommandRegistration(
  commands: readonly CommandDescriptor[],
  registry: CommandRegistry = getPluginCommandRegistry(),
): void {
  useEffect(() => registry.registerMany(commands), [commands, registry]);
}
