import { randomUUID } from "node:crypto";
import { readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { spacesFileSchema, type SpacesFile } from "../shared/spaces-schema";
import { atomicWriteJson } from "./atomic-io";
import { withFileLock, type FileLockOptions } from "./file-lock";
import { pluginDataRoot } from "./store";

const EMPTY: SpacesFile = { version: 1, entries: {}, log: [] };
const missingKey = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
const JSON_EXT = ".json";

/** `spaces.json` lives beside the boards; every change holds a cross-process lock and lands as an atomic rewrite. */
export class SpaceStore {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly root = pluginDataRoot(), private readonly lockOptions: FileLockOptions = {}) {}

  get file() { return join(this.root, "spaces" + JSON_EXT); }
  private get lock() { return this.file + ".lock"; }

  async read(): Promise<SpacesFile> {
    return this.readFile(false);
  }

  /** Reads land only after an atomic rename, so a lock-free read always sees one complete file. */
  private async readFile(quarantine: boolean, owned?: () => Promise<void>): Promise<SpacesFile> {
    const raw = await readFile(this.file, "utf8").catch(error => { if (missingKey(error)) return null; throw error; });
    if (raw === null) return structuredClone(EMPTY);
    try { return spacesFileSchema.parse(JSON.parse(raw)); }
    catch {
      if (quarantine) {
        await owned?.();
        await rename(this.file, `${this.file}.broken-${Date.now()}-${randomUUID().slice(0, 8)}`).catch(() => undefined);
      }
      return structuredClone(EMPTY);
    }
  }

  update(change: (current: SpacesFile) => SpacesFile | void): Promise<SpacesFile> {
    const run = this.queue.catch(() => undefined).then(() => withFileLock(this.lock, async owned => {
      const current = await this.readFile(true, owned);
      const draft = structuredClone(current);
      const next = change(draft) ?? draft;
      const value = spacesFileSchema.parse(next);
      await atomicWriteJson(this.file, value, { beforeRename: owned });
      return value;
    }, this.lockOptions));
    this.queue = run;
    return run;
  }
}
