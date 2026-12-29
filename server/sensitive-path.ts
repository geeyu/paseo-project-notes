import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { paseoHome } from "./store";

const SENSITIVE_SEGMENTS: Record<string, true> = { ".ssh": true, ".aws": true, ".gnupg": true, ".kube": true };
const SENSITIVE_SEGMENT_SEQUENCES: ReadonlyArray<readonly string[]> = [
  [".docker", "config.json"],
  [".config", "gh"],
  [".config", "gcloud"],
];
const SENSITIVE_NAMES: Record<string, true> = {
  ".netrc": true,
  ".npmrc": true,
  ".git-credentials": true,
  ".pypirc": true,
  ".pgpass": true,
  ".bash_history": true,
  ".zsh_history": true,
  id_rsa: true,
  id_dsa: true,
  id_ecdsa: true,
  id_ed25519: true,
  authorized_keys: true,
  "daemon-keypair.json": true,
};
const SENSITIVE_PASEO_FILES: Record<string, true> = {
  "config.json": true,
  "daemon-keypair.json": true,
  "cli-password": true,
};
const SENSITIVE_SUFFIXES = [".pem", ".key", ".p12", ".pfx", ".p8", ".jks", ".kdbx"];
const DENIED_SYSTEM_DIRS = [
  "/etc", "/private/etc",
  "/root", "/private/root",
  "/proc", "/private/proc",
  "/sys", "/private/sys",
  "/dev", "/private/dev",
  "/var/run", "/private/var/run",
];

function hasConsecutiveSegments(segments: readonly string[], needle: readonly string[]): boolean {
  if (needle.length === 0 || segments.length < needle.length) return false;
  outer: for (let i = 0; i <= segments.length - needle.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) {
      if (segments[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

export function isSameOrInside(parent: string, target: string): boolean {
  const normParent = path.resolve(parent).replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");
  const normTarget = path.resolve(target).replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");
  return normTarget === normParent || normTarget.startsWith(`${normParent}/`);
}

/** Credential files and system directories file previews and media pickers must never read, even via symlinks. */
export function isSensitivePath(file: string, env?: Record<string, string | undefined>): boolean {
  const expanded = file === "~"
    ? homedir()
    : file.startsWith("~/")
      ? path.join(homedir(), file.slice(2))
      : file;
  const resolved = path.resolve(expanded);
  const lowerBase = path.basename(resolved).toLowerCase();
  if (lowerBase === ".env" || lowerBase.startsWith(".env.")) return true;
  if (SENSITIVE_NAMES[lowerBase] === true) return true;
  if (SENSITIVE_SUFFIXES.some(suffix => lowerBase.endsWith(suffix))) return true;
  const segments = resolved.replace(/\\/g, "/").toLowerCase().split("/").filter(Boolean);
  if (segments.some(segment => SENSITIVE_SEGMENTS[segment] === true)) return true;
  if (SENSITIVE_SEGMENT_SEQUENCES.some(sequence => hasConsecutiveSegments(segments, sequence))) return true;
  if (DENIED_SYSTEM_DIRS.some(dir => isSameOrInside(dir, resolved))) return true;
  if (SENSITIVE_PASEO_FILES[lowerBase] === true) {
    const home = path.resolve(homedir());
    if (isSameOrInside(path.join(home, ".paseo"), resolved) || isSameOrInside(path.resolve(paseoHome(env)), resolved)) {
      return true;
    }
    const paseoIdx = segments.lastIndexOf(".paseo");
    if (paseoIdx >= 0 && paseoIdx === segments.length - 2) return true;
  }
  return false;
}

/** Async counterpart to `isSensitivePath` that also checks symlink-resolved Paseo home directories. */
export async function isSensitiveRealPath(real: string, env?: Record<string, string | undefined>): Promise<boolean> {
  if (isSensitivePath(real, env)) return true;
  const realBase = path.basename(real).toLowerCase();
  if (SENSITIVE_PASEO_FILES[realBase] !== true) return false;
  const paseoHomesReal = await Promise.all(
    [path.join(homedir(), ".paseo"), paseoHome(env)]
      .map(dir => realpath(dir).catch(() => path.resolve(dir))),
  );
  return paseoHomesReal.some(dir => isSameOrInside(dir, real));
}
