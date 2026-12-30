import path from "node:path";
import { LRUCache } from "lru-cache";
import { listDesignsForKeysInRoot, listDesignsForRoot } from "./design-library/meta";
import { cleanDesignInRoot, trashLibraryDesignAt, type CleanDesignResult } from "./design-library/mutations";
import {
  designLibraryRoot,
  withLibraryLock,
  type DesignLibraryEntry,
  type DesignLibraryFunctionsOptions,
  type LibraryOptions,
} from "./design-library/paths";
import { snapshotDesignInRoot, type SnapshotDesignInput, type SnapshotDesignResult } from "./design-library/snapshots";

/**
 * The design library: every design lives in one flat library under
 * `plugin-data/paseo-project-notes/designs/<key>/<slug>/`.
 * Baselines are plain file snapshots in `<designDir>/baselines/<version>/`; no git repository or external mount is involved.
 * Archiving a note or space never touches it; cleanDesign() is the only deletion path.
 */

export class DesignLibrary {
  readonly root: string;
  private now: () => Date;

  constructor(root: string = designLibraryRoot(), options: LibraryOptions = {}) {
    this.root = path.resolve(root);
    this.now = options.now ?? (() => new Date());
  }

  setNow(now: () => Date): void {
    this.now = now;
  }

  /** Serializes library mutations in-process and across processes on the resolved library root. */
  private serialize<T>(work: () => Promise<T>): Promise<T> {
    return withLibraryLock(this.root, work);
  }

  snapshotDesign(input: SnapshotDesignInput): Promise<SnapshotDesignResult> {
    return this.serialize(() => snapshotDesignInRoot(this.root, input, this.now));
  }

  listDesigns(): Promise<DesignLibraryEntry[]> {
    return listDesignsForRoot(this.root);
  }

  listDesignsForKeys(keys: readonly string[]): Promise<DesignLibraryEntry[]> {
    return listDesignsForKeysInRoot(this.root, keys);
  }

  cleanDesign(key: string, slug?: string): Promise<CleanDesignResult> {
    return this.serialize(() => cleanDesignInRoot(this.root, key, slug));
  }

  trashDesign(key: string, slug: string, now: number = Date.now()): Promise<{ trashedTo: string }> {
    return this.serialize(() => trashLibraryDesignAt(this.root, key, slug, now));
  }
}

const libraries = new LRUCache<string, DesignLibrary>({ max: 32 });

function libraryFor(options: DesignLibraryFunctionsOptions = {}): DesignLibrary {
  const root = path.resolve(options.root ?? designLibraryRoot(options.env));
  let library = libraries.get(root);
  if (!library) {
    library = new DesignLibrary(root, { now: options.now });
    libraries.set(root, library);
  } else if (options.now) {
    library.setNow(options.now);
  }
  return library;
}

export function snapshotDesign(input: SnapshotDesignInput, options: DesignLibraryFunctionsOptions = {}): Promise<SnapshotDesignResult> {
  return libraryFor(options).snapshotDesign(input);
}

export function listDesigns(options: DesignLibraryFunctionsOptions = {}): Promise<DesignLibraryEntry[]> {
  return libraryFor(options).listDesigns();
}

export function listDesignsForKeys(keys: readonly string[], options: DesignLibraryFunctionsOptions = {}): Promise<DesignLibraryEntry[]> {
  return libraryFor(options).listDesignsForKeys(keys);
}

export function cleanDesign(key: string, slug?: string, options: DesignLibraryFunctionsOptions = {}): Promise<CleanDesignResult> {
  return libraryFor(options).cleanDesign(key, slug);
}

export {
  assertSafeSegment, copyDesignTree, designLibraryRoot, REPORT_LIBRARY_KEY,
  type CopyDesignOptions, type CopyDesignResult, type DesignLibraryEntry, type DesignLibraryFunctionsOptions,
} from "./design-library/paths";

export {
  designFoldersFile, designMetaFile, isImplementationLaunch, isImplementationStage, needsDevSyncFor,
  readDesignFolderManifest, readDesignFolders, readDesignMeta, readDesignState, resolveDesignFolder,
  setLibraryDesignState, updateDesignFolder, updateDesignKeyMeta, updateDesignMeta, updateDesignMetaInTx,
  type DesignArtboardMeta, type DesignFolderMeta, type DesignMeta, type DesignStateSnapshot, type LaunchRecordLike,
} from "./design-library/meta";

export {
  captureRevisionSnapshot, fingerprintDesignDir, listRevisionSnapshots, resolveRevisionSnapshotDir, restoreDesignSnapshot,
  type CaptureRevisionInput, type FingerprintResult, type RestoreDesignSnapshotInput, type SnapshotDesignInput, type SnapshotDesignResult,
} from "./design-library/snapshots";

export {
  cleanDesignTrash, createBlankDesignInLibrary, createLibraryDesign, listDesignTrash, renameLibraryDesign, trashLibraryDesign,
  type CleanDesignResult, type CreateBlankDesignOptions, type TrashedDesignEntry,
} from "./design-library/mutations";

export {
  fingerprintDesignWorkingTree, forkVersionNode, nextVersionId, resolveVersionSnapshotDir,
  saveVersionNode, setPrimaryVersionNode, switchVersionNode, VERSION_CONTENT_IGNORE,
  type ForkVersionNodeOptions, type ForkVersionNodeResult, type SaveVersionNodeOptions,
  type SaveVersionNodeResult, type SwitchVersionNodeOptions, type SwitchVersionNodeResult,
} from "./design-library/version-tree";
