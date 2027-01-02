#!/usr/bin/env node
/**
 * Generates or verifies the frozen SemVer v1.0 public contract snapshot (`contracts/v1.0/contract-lock.json`).
 * Usage:
 *   node scripts/generate-v1-contract-lock.mjs           # writes/updates contracts/v1.0/contract-lock.json
 *   node scripts/generate-v1-contract-lock.mjs --check   # exits non-zero on any contract drift
 */
import { build } from "esbuild";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const checkOnly = process.argv.includes("--check");
const lockFile = path.join(root, "contracts", "v1.0", "contract-lock.json");

const tmpOut = path.join(tmpdir(), `pn-v1-contract-${process.pid}-${Date.now()}.mjs`);
let snapshot;
try {
  await build({
    absWorkingDir: root,
    entryPoints: ["server/v1-contract-lock.ts"],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    external: ["@getpaseo/plugin", "@getpaseo/plugin/*"],
    banner: {
      js: "import { createRequire as __paseoCreateRequire } from 'node:module'; const require = __paseoCreateRequire(import.meta.url);",
    },
    outfile: tmpOut,
    logLevel: "silent",
  });

  const { buildV1ContractSnapshot } = await import(pathToFileURL(tmpOut).href);
  snapshot = buildV1ContractSnapshot(root);
} finally {
  rmSync(tmpOut, { force: true });
}
const serialized = `${JSON.stringify(snapshot, null, 2)}\n`;

if (checkOnly) {
  if (!existsSync(lockFile)) {
    console.error(`Missing v1.0 contract lock file: ${lockFile}`);
    process.exit(1);
  }
  const expected = readFileSync(lockFile, "utf8");
  if (expected !== serialized) {
    console.error("v1.0 public contract drift detected against contracts/v1.0/contract-lock.json!");
    process.exit(1);
  }
  if (!snapshot.providerCompatibility.claude || !snapshot.providerCompatibility.gemini || !snapshot.providerCompatibility.openai) {
    console.error(`Provider compatibility matrix failed: ${snapshot.providerCompatibility.issues.join("; ")}`);
    process.exit(1);
  }
  console.log(
    `v1.0 Contract Lock PASS: tools=${snapshot.mcpToolCount}, cli=${Object.keys(snapshot.cliCommands).length}, rpcs=${snapshot.rpcContracts.length}, subs=${snapshot.subscriptionContracts.length}, providers=claude+gemini+openai`,
  );
  process.exit(0);
}

mkdirSync(path.dirname(lockFile), { recursive: true });
writeFileSync(lockFile, serialized, "utf8");
console.log(
  `Wrote ${path.relative(root, lockFile)}: tools=${snapshot.mcpToolCount}, cli=${Object.keys(snapshot.cliCommands).length}, rpcs=${snapshot.rpcContracts.length}, subs=${snapshot.subscriptionContracts.length}`,
);
