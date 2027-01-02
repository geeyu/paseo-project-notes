import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { handoffPrompt } from "../shared/canvas/prompts";
import { ADMIN_TOOL_DESCRIPTIONS, getAdminSchemaManifest, PLUGIN_VERSION } from "./admin-service";
import { designAuthoringGuide } from "./canvas/guide";
import { DESIGN_COMMAND_SPECS } from "./cli-admin/design-commands";
import { PM_COMMAND_SPECS } from "./cli-admin/pm-commands";

export interface V1ContractSnapshot {
  contractVersion: "1.0.0";
  pluginVersion: string;
  mcpToolCount: number;
  mcpTools: Array<{
    name: string;
    schemaSha256: string;
    discriminators: string[];
  }>;
  cliCommands: Record<string, string[]>;
  cliSchemaSha256: string;
  rpcContracts: string[];
  rpcSchemaSha256: string;
  subscriptionContracts: string[];
  providerCompatibility: {
    claude: boolean;
    gemini: boolean;
    openai: boolean;
    issues: string[];
    diagnostics: {
      topLevelUnionTools: string[];
      localDefsTools: string[];
      allToolsValidMcpJsonSchema: boolean;
    };
  };
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function extractDiscriminators(schema: Record<string, unknown>): string[] {
  const variants = (Array.isArray(schema.oneOf) ? schema.oneOf : Array.isArray(schema.anyOf) ? schema.anyOf : []) as Array<Record<string, unknown>>;
  const out: string[] = [];
  for (const variant of variants) {
    const props = variant.properties as Record<string, Record<string, unknown>> | undefined;
    const tag = props?.action ?? props?.op;
    if (tag && typeof tag.const === "string") out.push(tag.const);
  }
  return out.sort();
}

function collectSharedRpcContracts(repoRoot: string): {
  rpcs: string[];
  subscriptions: string[];
  rpcSchemaSha256: string;
} {
  const sharedDir = path.join(repoRoot, "shared");
  const rpcs = new Set<string>();
  const subs = new Set<string>();
  const rpcFiles: Array<{ rel: string; content: string }> = [];

  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name === "generated" || entry.name === "locales") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith(".ts")) continue;
      const src = readFileSync(full, "utf8");
      const rel = path.relative(sharedDir, full).replace(/\\/g, "/");
      let hasContract = false;

      // Expand known dynamic RPC factory prefix (`defineDeferredSendRpcs("project-notes")`).
      for (const m of src.matchAll(/defineRpc\(\s*\{\s*name:\s*["'`]([^"'`]+)["'`]/g)) {
        const rawName = m[1];
        if (!rawName) continue;
        hasContract = true;
        if (rawName.includes("${prefix}")) {
          rpcs.add(rawName.replaceAll("${prefix}", "project-notes"));
        } else if (!rawName.includes("${")) {
          rpcs.add(rawName);
        }
      }
      for (const m of src.matchAll(/defineSubscription\(\s*\{\s*name:\s*["'`]([^"'`]+)["'`]/g)) {
        const rawName = m[1];
        if (!rawName || rawName.includes("${")) continue;
        hasContract = true;
        subs.add(rawName);
      }
      if (hasContract || /schema|contract|reconcile|entity-graph/i.test(rel)) {
        rpcFiles.push({ rel, content: src.replace(/\r\n/g, "\n") });
      }
    }
  };
  walk(sharedDir);
  rpcFiles.sort((a, b) => a.rel.localeCompare(b.rel));
  const rpcHash = createHash("sha256");
  for (const f of rpcFiles) {
    rpcHash.update(`${f.rel}\n${f.content}\n`);
  }

  return {
    rpcs: [...rpcs].sort(),
    subscriptions: [...subs].sort(),
    rpcSchemaSha256: rpcHash.digest("hex").slice(0, 24),
  };
}

function collectExternalRefs(node: unknown, out: string[]): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectExternalRefs(item, out);
    return;
  }
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === "$ref" && typeof v === "string" && !v.startsWith("#/")) {
      out.push(v);
    } else {
      collectExternalRefs(v, out);
    }
  }
}

function hasLocalDefs(node: Record<string, unknown>): boolean {
  return Boolean(node.$defs && typeof node.$defs === "object" && Object.keys(node.$defs as object).length > 0);
}

function validateProviderMatrix(manifest: ReturnType<typeof getAdminSchemaManifest>): V1ContractSnapshot["providerCompatibility"] {
  const issues: string[] = [];
  const claudeIssues: string[] = [];
  const geminiIssues: string[] = [];
  const openaiIssues: string[] = [];
  const topLevelUnionTools: string[] = [];
  const localDefsTools: string[] = [];

  const TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
  const PROPRIETARY_TAG_RE = /<function_calls>|<tool_code>|<\|im_start\|>|<\|endoftext\|>/i;

  for (const tool of manifest.agentTools) {
    if (!TOOL_NAME_RE.test(tool.name)) {
      const msg = `Tool name "${tool.name}" violates Claude/Gemini/OpenAI identifier constraint`;
      issues.push(msg);
      claudeIssues.push(msg);
      geminiIssues.push(msg);
      openaiIssues.push(msg);
    }
    const desc = ADMIN_TOOL_DESCRIPTIONS[tool.name as keyof typeof ADMIN_TOOL_DESCRIPTIONS] ?? "";
    if (!desc.trim() || desc.length > 1800) {
      const msg = `Tool "${tool.name}" description length (${desc.length}) out of [1, 1800] provider budget`;
      issues.push(msg);
      claudeIssues.push(msg);
      geminiIssues.push(msg);
      openaiIssues.push(msg);
    }
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(desc)) {
      const msg = `Tool "${tool.name}" description contains control characters`;
      issues.push(msg);
      claudeIssues.push(msg);
      geminiIssues.push(msg);
      openaiIssues.push(msg);
    }
    const schema = tool.inputJsonSchema as Record<string, unknown>;
    const isObjectRoot = schema.type === "object";
    const isUnionRoot = Array.isArray(schema.oneOf) || Array.isArray(schema.anyOf);
    if (!isObjectRoot && !isUnionRoot) {
      const msg = `Tool "${tool.name}" inputJsonSchema is neither object nor union-of-objects`;
      issues.push(msg);
      claudeIssues.push(msg);
      geminiIssues.push(msg);
      openaiIssues.push(msg);
    }
    if (isUnionRoot) {
      topLevelUnionTools.push(tool.name);
      // Every union branch must itself be an object with a discriminator (`action` or `op`) so MCP host
      // adapters (Claude/Gemini/OpenAI) can flatten or route unambiguously.
      const variants = (schema.oneOf ?? schema.anyOf) as Array<Record<string, unknown>>;
      for (const variant of variants) {
        if (variant.type !== "object" || !variant.properties) {
          const msg = `Tool "${tool.name}" union branch is missing object properties`;
          issues.push(msg);
          claudeIssues.push(msg);
          geminiIssues.push(msg);
          openaiIssues.push(msg);
        }
      }
    }
    if (hasLocalDefs(schema)) {
      localDefsTools.push(tool.name);
    }
    const externalRefs: string[] = [];
    collectExternalRefs(schema, externalRefs);
    if (externalRefs.length > 0) {
      const msg = `Tool "${tool.name}" contains non-local $ref: ${externalRefs.join(", ")}`;
      issues.push(msg);
      claudeIssues.push(msg);
      geminiIssues.push(msg);
      openaiIssues.push(msg);
    }
    // OpenAI enforces <= 1024 char tool descriptions on some legacy endpoints; track strict upper bound.
    const serializedBytes = Buffer.byteLength(JSON.stringify(schema), "utf8");
    if (serializedBytes > 16_384) {
      const msg = `Tool "${tool.name}" JSON Schema (${serializedBytes} B) exceeds 16 KiB cross-provider limit`;
      issues.push(msg);
      openaiIssues.push(msg);
      geminiIssues.push(msg);
    }
  }

  for (const archetype of ["diagram", "spec", "ui"] as const) {
    const guide = designAuthoringGuide({ archetype, designId: "dsn-12345678/sample", directory: "/tmp/sample" });
    if (!guide.trim() || guide.length > 8000 || PROPRIETARY_TAG_RE.test(guide)) {
      const msg = `Authoring guide for "${archetype}" failed provider-neutral prompt check`;
      issues.push(msg);
      claudeIssues.push(msg);
      geminiIssues.push(msg);
      openaiIssues.push(msg);
    }
  }
  const sampleHandoff = handoffPrompt({
    slug: "sample",
    directory: "/tmp/designs/dsn-12345678",
    manifest: {
      version: 1,
      title: "Sample",
      kind: "one-pager",
      archetype: "spec",
      artboards: [{ id: "main", title: "Main", file: "main.html", width: 1440 }],
    },
    manifestError: null,
    links: [],
    comments: [],
    workflow: null,
  });
  if (!sampleHandoff.trim() || sampleHandoff.length > 12_000 || PROPRIETARY_TAG_RE.test(sampleHandoff)) {
    const msg = "handoffPrompt failed provider-neutral prompt check";
    issues.push(msg);
    claudeIssues.push(msg);
    geminiIssues.push(msg);
    openaiIssues.push(msg);
  }

  return {
    claude: claudeIssues.length === 0,
    gemini: geminiIssues.length === 0,
    openai: openaiIssues.length === 0,
    issues,
    diagnostics: {
      topLevelUnionTools: topLevelUnionTools.sort(),
      localDefsTools: localDefsTools.sort(),
      allToolsValidMcpJsonSchema: issues.length === 0,
    },
  };
}

/** Builds the canonical v1.0 SemVer frozen public contract snapshot across MCP, CLI, RPC, and LLM providers. */
export function buildV1ContractSnapshot(repoRoot: string): V1ContractSnapshot {
  const manifest = getAdminSchemaManifest();
  const mcpTools = manifest.agentTools
    .map(tool => ({
      name: tool.name,
      schemaSha256: createHash("sha256").update(stableJson(tool.inputJsonSchema)).digest("hex").slice(0, 24),
      discriminators: extractDiscriminators(tool.inputJsonSchema as Record<string, unknown>),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const cliCommands: Record<string, string[]> = {};
  const cliFullSpecs: Record<string, unknown> = {};
  for (const spec of [...PM_COMMAND_SPECS, ...DESIGN_COMMAND_SPECS]) {
    const subs = [...(spec.subcommands ?? [])].sort((a, b) => a.name.localeCompare(b.name));
    cliCommands[spec.name] = subs.map(sub => sub.name);
    cliFullSpecs[spec.name] = {
      values: [...(spec.values ?? [])].sort(),
      flags: [...(spec.flags ?? [])].sort(),
      subcommands: subs.map(sub => ({
        name: sub.name,
        values: [...(sub.values ?? [])].sort(),
        flags: [...(sub.flags ?? [])].sort(),
      })),
    };
  }
  const sortedCliCommands = Object.fromEntries(
    Object.entries(cliCommands).sort(([a], [b]) => a.localeCompare(b)),
  );
  const cliSchemaSha256 = createHash("sha256").update(stableJson(cliFullSpecs)).digest("hex").slice(0, 24);

  const { rpcs, subscriptions, rpcSchemaSha256 } = collectSharedRpcContracts(repoRoot);
  const providerCompatibility = validateProviderMatrix(manifest);

  return {
    contractVersion: "1.0.0",
    pluginVersion: PLUGIN_VERSION,
    mcpToolCount: mcpTools.length,
    mcpTools,
    cliCommands: sortedCliCommands,
    cliSchemaSha256,
    rpcContracts: rpcs,
    rpcSchemaSha256,
    subscriptionContracts: subscriptions,
    providerCompatibility,
  };
}
