import { describe, expect, it } from "vitest";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { build } from "esbuild";
import { PLUGIN_ID, pluginDataRoot } from "../server/store";

// The registry installs exactly what is committed: a Git install runs the manifest build with production
// dependencies only, so the CLI bundle must not need anything from devDependencies.
const root = join(__dirname, "..");
const json = async (name: string) => JSON.parse(await readFile(join(root, name), "utf8"));
const packageOf = (input: string) => /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input)?.[1] ?? null;

describe("packaging", () => {
  it("installs production dependencies from the lockfile, then builds the CLI", async () => {
    const manifest = await json("paseo-plugin.json"), pkg = await json("package.json");
    expect(manifest.id).toBe("paseo-project-notes");
    expect(PLUGIN_ID).toBe(manifest.id);
    expect(manifest.build).toEqual([["npm", "ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], ["npm", "run", "build"]]);
    expect(Object.keys(pkg.dependencies).sort()).toEqual([
      "chokidar",
      "croner",
      "css-tree",
      "entities",
      "esbuild",
      "fflate",
      "fuse.js",
      "get-port",
      "i18next",
      "image-size",
      "ipaddr.js",
      "isbinaryfile",
      "lru-cache",
      "magic-string",
      "marked",
      "mime",
      "p-limit",
      "p-timeout",
      "parse5",
      "proper-lockfile",
      "sharp",
      "sirv",
      "style-to-object",
      "zod",
    ]);
    expect(pkg.scripts.build).toMatch(/^esbuild server\/cli\.ts --bundle .*--outfile=bin\/notes\.mjs/);
  });

  it("bundles the CLI from production dependencies and local sources only", async () => {
    const result = await build({ absWorkingDir: root, entryPoints: ["server/cli.ts"], bundle: true, platform: "node", target: "node22", format: "esm", outfile: "bin/notes.mjs", write: false, metafile: true, logLevel: "silent" });
    const allInputs = Object.keys(result.metafile.inputs);
    const languageInputs = allInputs.filter(input => /^(server\/(locales|i18n-server)\.ts|shared\/(i18n\.ts|text\.ts|locales\/))/.test(input));
    expect(languageInputs.sort()).toEqual(["server/i18n-server.ts", "server/locales.ts", "shared/i18n.ts", "shared/locales/en.json", "shared/locales/kit/en.json", "shared/locales/kit/zh-CN.json", "shared/locales/zh-CN.json", "shared/text.ts"]);
    const inputs = allInputs.filter(input => !languageInputs.includes(input));
    expect(inputs.filter(input => packageOf(input) === null).sort()).toEqual([
      "server/admin-service.ts",
      "server/atomic-io.ts",
      "server/canvas/check.ts",
      "server/canvas/color-gate.ts",
      "server/canvas/compress.ts",
      "server/canvas/css-ast.ts",
      "server/canvas/generated-presets.ts",
      "server/canvas/guide.ts",
      "server/canvas/html-patch.ts",
      "server/canvas/inline.ts",
      "server/canvas/markdown.ts",
      "server/canvas/paths.ts",
      "server/canvas/repo.ts",
      "server/canvas/store.ts",
      "server/canvas/zip.ts",
      "server/cli-admin.ts",
      "server/cli.ts",
      "server/design-library.ts",
      "server/file-lock.ts",
      "server/links.ts",
      "server/mcp-stdio.ts",
      "server/path-lock.ts",
      "server/reconciler.ts",
      "server/report-server.ts",
      "server/report.ts",
      "server/space-store.ts",
      "server/store.ts",
      "server/taxonomy.ts",
      "shared/admin-contract.ts",
      "shared/canvas/design.ts",
      "shared/canvas/intent.ts",
      "shared/canvas/themes.ts",
      "shared/canvas/tweaks.ts",
      "shared/design-share-html.ts",
      "shared/html-utils.ts",
      "shared/links.ts",
      "shared/organize.ts",
      "shared/precision-tokens.ts",
      "shared/report.ts",
      "shared/schema.ts",
      "shared/share-hub-html.ts",
      "shared/spaces-schema.ts",
      "shared/taxonomy-schema.ts",
    ]);
    expect([...new Set(inputs.map(packageOf).filter(Boolean))].sort()).toEqual([
      "@jridgewell/sourcemap-codec",
      "@polka/url",
      "css-tree",
      "entities",
      "fflate",
      "get-port",
      "graceful-fs",
      "i18next",
      "image-size",
      "inline-style-parser",
      "ipaddr.js",
      "lru-cache",
      "magic-string",
      "marked",
      "mime",
      "mrmime",
      "p-limit",
      "p-timeout",
      "parse5",
      "proper-lockfile",
      "retry",
      "signal-exit",
      "sirv",
      "source-map-js",
      "style-to-object",
      "totalist",
      "yocto-queue",
      "zod",
    ]);
  });

  it("pins the Paseo SDK to the manifest minimum and resolves every package from the public registry", async () => {
    const manifest = await json("paseo-plugin.json"), pkg = await json("package.json"), lock = await json("package-lock.json");
    const minimum = /^>=(\d+\.\d+\.\d+)$/.exec(manifest.requirements.paseo)?.[1];
    expect(minimum).toBe("0.22.0");
    expect(manifest.requirements.app).toBe(">=0.22.0");
    expect(manifest.translations?.en).toMatchObject({ name: expect.any(String), description: expect.any(String) });
    for (const name of ["@getpaseo/plugin", "@getpaseo/client", "@getpaseo/protocol"]) {
      expect(pkg.devDependencies[name]).toBe(minimum);
      expect(lock.packages[`node_modules/${name}`].version).toBe(minimum);
    }
    expect([lock.version, lock.packages[""].version]).toEqual([pkg.version, pkg.version]);
    const foreign = Object.entries(lock.packages as Record<string, { resolved?: string }>).filter(([, entry]) => entry.resolved && !entry.resolved.startsWith("https://registry.npmjs.org/"));
    expect(foreign).toEqual([]);
  });

  it("ships the icon and screenshots the manifest lists", async () => {
    const manifest = await json("paseo-plugin.json");
    const icon = await readFile(join(root, manifest.icon));
    expect(icon.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect([icon.readUInt32BE(16), icon.readUInt32BE(20)]).toEqual([512, 512]);
    expect(manifest.media.length).toBeGreaterThan(0);
    for (const file of manifest.media) {
      expect(file).toMatch(/^assets\/[\w-]+\.png$/);
      expect((await stat(join(root, file))).size).toBeLessThan(400_000);
    }
  });

  it("keeps index.client.tsx and every client chunk strictly within Paseo host module allowlist", async () => {
    const allowed = new Set([
      "@getpaseo/plugin",
      "@getpaseo/plugin/client",
      "@getpaseo/plugin/client/react-native",
      "@getpaseo/plugin/client/ui",
      "@tanstack/react-query",
      "react",
      "react/jsx-runtime",
      "react-dom",
      "react-native",
      "zod",
    ]);
    const clientEntry = await build({
      absWorkingDir: root,
      entryPoints: ["index.client.tsx"],
      bundle: true,
      platform: "browser",
      target: ["es2020"],
      jsx: "automatic",
      packages: "external",
      write: false,
      metafile: true,
      logLevel: "silent",
    });
    const entryExternals = new Set<string>();
    for (const out of Object.values(clientEntry.metafile.outputs)) {
      for (const imp of out.imports) if (imp.external) entryExternals.add(imp.path);
    }
    expect([...entryExternals].filter(dep => !allowed.has(dep))).toEqual([]);

    // Paseo's client compiler does not externalize react-dom; ensure index.client.tsx never statically bundles react-dom.
    const hostCompiledEntry = await build({
      absWorkingDir: root,
      entryPoints: ["index.client.tsx"],
      bundle: true,
      platform: "browser",
      target: ["es2020"],
      jsx: "automatic",
      external: ["@getpaseo/plugin", "@getpaseo/plugin/*", "@tanstack/react-query", "react", "react/*", "react-native", "zod"],
      write: false,
      metafile: true,
      logLevel: "silent",
    });
    const bundledNodeModules = Object.keys(hostCompiledEntry.metafile.inputs).filter(input => input.includes("node_modules/"));
    expect(bundledNodeModules).toEqual([]);

    const chunks: Array<{ name: string }> = await json("client-chunks.json");
    for (const chunk of chunks) {
      const bundle = await readFile(join(root, "server", "generated", `${chunk.name}-chunk.txt`), "utf8");
      const requires = [...new Set([...bundle.matchAll(/require\("([^"]+)"\)/g)].map(match => match[1]!))];
      expect(requires.filter(dep => !allowed.has(dep))).toEqual([]);
    }
  });

  it("resolves pluginDataRoot directly under plugin-data/paseo-project-notes", () => {
    expect(pluginDataRoot({ PASEO_HOME: "/srv/paseo" })).toBe("/srv/paseo/plugin-data/paseo-project-notes");
  });
});
