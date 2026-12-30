const FILE_HASH_LINE_SUFFIX_RE = /#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i;
const FILE_COLON_LINE_SUFFIX_RE = /:(\d+)(?::\d+|-\d+)?$/;

/** True when a path ends with a GitHub/IDE `#L12` / `#L12-L34` / `#L12C4` line-anchor suffix. */
export function hasFileHashLineSuffix(raw: string): boolean {
  return FILE_HASH_LINE_SUFFIX_RE.test(raw.trim());
}

/** Strips trailing `:line`, `:line:col`, `#L12`, `#L12-L34`, `#L12C4` suffixes without breaking Windows drive letters. */
export function stripFileLineSuffix(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (FILE_HASH_LINE_SUFFIX_RE.test(trimmed)) {
    const stripped = trimmed.replace(FILE_HASH_LINE_SUFFIX_RE, "");
    if (stripped) return stripped;
  }
  const colonMatch = FILE_COLON_LINE_SUFFIX_RE.exec(trimmed);
  if (colonMatch) {
    const prefix = trimmed.slice(0, colonMatch.index);
    if (prefix.length > 1 && !/^[a-z]:$/i.test(prefix) && !/:\/\/[^/]*$/.test(prefix)) {
      return prefix;
    }
  }
  return trimmed;
}

/**
 * Semantic classification for entries in `TaskSnapshot.authorityRefs`.
 *
 * Product boundary (single source of truth shared by server write guards & client UI):
 * - `"design"`: Design Canvas references (`design:<key>/<slug>`, `pn:key:...`, `dsn-xxxx/slug`).
 *   Primary task designs belong on the entity link graph (`linkDesignIds` / `pm_link`) and render at the top of Task Detail;
 *   duplicate entries already shown in the top design section are suppressed in the snapshot card.
 * - `"doc"`: Human-readable specification & product documents (`.md`, `.pdf`, `.txt`, `.docx`, or API/schema contracts such
 *   as `spec/.../*.yaml`, `openapi.yaml`, `.proto`, `.graphql`).
 * - `"link"`: External web URLs (`https://`, `http://`) and knowledge-base URIs (`viking://`, `OpenViking:`).
 * - `"rejected"`: Implementation source code files (`.ts`, `.tsx`, `.go`, `.py`, `.rs`, etc.), build/tool configs
 *   (`package.json`, `tsconfig.json`, `Makefile`), and bare commit/text fragments (`"repo-name abc1234"`). Code changes
 *   belong in `snapshot.branch` + `snapshot.headCommit`, never in user-facing artifacts/reference docs.
 */
export type AuthorityRefKind = "design" | "doc" | "link" | "rejected";

export interface DesignAuthorityTarget {
  key: string | null;
  slug: string;
  fullKey: string | null;
}

const DESIGN_REF_PATH_RE = /^(?:note-[0-9a-f-]{8,}|(?:dsn|ws)-[0-9a-f]{6,})\/[^\s]+$/i;
const WEB_URL_RE = /^https?:\/\/[^\s]+$/i;
const KNOWLEDGE_URI_RE = /^(?:viking:\/\/|openviking:)[^\s]+$/i;
const URI_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const WINDOWS_DRIVE_RE = /^[a-z]:[\\/]/i;

const CODE_OR_BUILD_EXT_RE = /\.(?:[cm]?[jt]sx?|d\.ts|go|py|pyi|rs|java|kt|kts|swift|m|mm|c|cc|cpp|cxx|h|hh|hpp|cs|php|rb|scala|lua|zig|ex|exs|erl|clj|dart|vue|svelte|astro|s?css|less|sass|styl|html?|sh|bash|zsh|fish|ps1|bat|cmd|sql|lock|map|wasm|exe|dll|so|dylib|o|a|class|jar|pyc|pyo|env)$/i;
const HUMAN_DOC_EXT_RE = /\.(?:md|mdx|markdown|pdf|txt|docx?|pptx?|xlsx?|csv|rst|adoc|org|rtf|epub|pages|key|numbers)$/i;
const ALWAYS_CONTRACT_EXT_RE = /\.(?:proto|graphql|gql|raml|avsc)$/i;
const STRUCTURED_SPEC_EXT_RE = /\.(?:ya?ml|json|toml)$/i;

const BUILD_CONFIG_BASENAME_RE = /^(?:package(?:-lock)?|tsconfig(?:\.[^/]+)?|jsconfig|composer|manifest|settings|extensions|launch|tasks|biome|eslint[^/]*|prettier[^/]*|babel[^/]*|jest[^/]*|vitest[^/]*|turbo|nx|lerna|renovate|dependabot)\.json$|^(?:pnpm-lock|docker-compose[^/]*|compose[^/]*|gitlab-ci[^/]*|dependabot|codecov|pre-commit-config|cargo|pyproject|poetry)\.ya?ml$|^(?:cargo|pyproject|poetry|rustfmt|clippy|taplo|foundry)\.toml$/i;
const SPEC_DIR_SEGMENT_RE = /(?:^|\/)(?:specs?|docs?|prds?|rfcs?|adrs?|apis?|openapi|swagger|schemas?|contracts?|ir|architecture|design-docs?|产品设计|架构|规范|文档|方案|需求)[^/]*\//i;
const SPEC_BASENAME_HINT_RE = /(?:^|[-_.])(?:openapi|asyncapi|swagger|schema|spec|contract|api|prd|rfc)(?:[-_.]|\.)/i;

function unwrapLocalPath(trimmed: string): string | null {
  let raw = trimmed;
  if (/^file:\/\//i.test(raw)) {
    raw = raw.replace(/^file:\/\/(?:localhost)?/i, "");
    try { raw = decodeURIComponent(raw); } catch { /* keep raw */ }
  } else if (/^file:/i.test(raw)) {
    raw = raw.slice("file:".length).trim();
  }
  const withoutLine = stripFileLineSuffix(raw).trim();
  if (!withoutLine) return null;
  if (URI_SCHEME_RE.test(withoutLine) && !WINDOWS_DRIVE_RE.test(withoutLine)) {
    return null;
  }
  return withoutLine.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

/** Extracts normalized `(key, slug, fullKey)` from a design authority ref, or `null` if not a design reference. */
export function extractDesignAuthorityTarget(ref: string): DesignAuthorityTarget | null {
  const trimmed = ref.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  const hasExplicitPrefix = /^design:/i.test(trimmed) || /^pn:(?:key|snap):/i.test(trimmed);
  const candidate = trimmed.replace(/^design:/i, "").replace(/^pn:(?:key|snap):/i, "").trim();
  if (!candidate || /\s/.test(candidate)) return null;
  if (!hasExplicitPrefix && !DESIGN_REF_PATH_RE.test(candidate)) return null;
  const slashIdx = candidate.indexOf("/");
  const key = slashIdx >= 0 ? candidate.slice(0, slashIdx).trim() || null : null;
  const slug = (slashIdx >= 0 ? candidate.slice(slashIdx + 1) : candidate).replace(/\/+$/, "").trim();
  if (!slug || CODE_OR_BUILD_EXT_RE.test(slug)) return null;
  return {
    key,
    slug,
    fullKey: key ? `${key}/${slug}` : null,
  };
}

/** Classifies a single `snapshot.authorityRefs` entry according to the product boundary. */
export function classifyAuthorityRef(ref: string): AuthorityRefKind {
  const trimmed = ref.trim();
  if (!trimmed) return "rejected";

  if (extractDesignAuthorityTarget(trimmed)) return "design";

  if (WEB_URL_RE.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.hostname) return "link";
    } catch {
      return "rejected";
    }
    return "rejected";
  }

  if (KNOWLEDGE_URI_RE.test(trimmed)) return "link";

  const localPath = unwrapLocalPath(trimmed);
  if (!localPath) return "rejected";

  // Reject bare prose / commit fragments without path separator or file extension (e.g. "matey-server d06e6c78").
  const slashIdx = localPath.lastIndexOf("/");
  const baseName = slashIdx >= 0 ? localPath.slice(slashIdx + 1) : localPath;
  if (!baseName) return "rejected";
  if (CODE_OR_BUILD_EXT_RE.test(baseName)) return "rejected";

  if (HUMAN_DOC_EXT_RE.test(baseName)) return "doc";
  if (ALWAYS_CONTRACT_EXT_RE.test(baseName)) return "doc";

  if (STRUCTURED_SPEC_EXT_RE.test(baseName)) {
    if (BUILD_CONFIG_BASENAME_RE.test(baseName)) return "rejected";
    if (SPEC_DIR_SEGMENT_RE.test(localPath) || SPEC_BASENAME_HINT_RE.test(baseName)) {
      return "doc";
    }
    return "rejected";
  }

  return "rejected";
}

export interface SanitizedAuthorityRefsResult {
  kept: string[];
  dropped: string[];
}

/**
 * Deduplicates and strips rejected entries (source code files, build configs, bare commit strings)
 * from `snapshot.authorityRefs`, capping at `max` entries (default 8).
 */
export function sanitizeAuthorityRefs(
  refs: readonly string[] | null | undefined,
  max = 8,
): SanitizedAuthorityRefsResult {
  const kept: string[] = [];
  const dropped: string[] = [];
  const seen = new Set<string>();
  for (const raw of refs ?? []) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    if (classifyAuthorityRef(trimmed) === "rejected") {
      dropped.push(trimmed);
      continue;
    }
    if (kept.length < max) kept.push(trimmed);
  }
  return { kept, dropped };
}

/**
 * Returns a copy of `snapshot` with `authorityRefs` sanitized (or deleted when empty).
 * Returns the original reference unchanged when no sanitization is needed.
 */
export function sanitizeTaskSnapshot<T extends { authorityRefs?: string[] } | null | undefined>(
  snapshot: T,
  max = 8,
): T {
  if (!snapshot || !Array.isArray(snapshot.authorityRefs)) return snapshot;
  const { kept } = sanitizeAuthorityRefs(snapshot.authorityRefs, max);
  const same = kept.length === snapshot.authorityRefs.length
    && kept.every((entry, idx) => entry === snapshot.authorityRefs![idx]);
  if (same) return snapshot;
  const next = { ...snapshot };
  if (kept.length > 0) next.authorityRefs = kept;
  else delete next.authorityRefs;
  return next as T;
}

export interface LinkedDesignIdentity {
  key?: string | null;
  slug?: string | null;
}

/**
 * Returns true when a `design` authority ref already refers to one of the designs displayed in the
 * task's dedicated top Design section, preventing duplicate design rows in `TaskSnapshotCard`.
 * Matches strictly by `(key, slug)` when both sides carry a key, and falls back to `slug` when either omits a key.
 */
export function isDuplicateLinkedDesignRef(
  ref: string,
  linkedDesigns: readonly LinkedDesignIdentity[] | undefined,
): boolean {
  if (!linkedDesigns || linkedDesigns.length === 0) return false;
  const target = extractDesignAuthorityTarget(ref);
  if (!target) return false;
  return linkedDesigns.some(entry => {
    const entrySlug = entry.slug?.trim() || "";
    const entryKey = entry.key?.trim() || null;
    if (!entrySlug || entrySlug !== target.slug) return false;
    if (target.key && entryKey) return target.key === entryKey;
    return true;
  });
}
