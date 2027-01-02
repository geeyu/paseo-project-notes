import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { join } from "node:path";
import { build } from "esbuild";
import { PLUGIN_VERSION } from "../server/admin-service";
import { resolveHubBuildHash } from "../server/report-server/hub-process";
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
    expect(PLUGIN_VERSION).toBe(pkg.version);
    expect(manifest.build).toEqual([["npm", "ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], ["npm", "run", "build"]]);
    expect(Object.keys(pkg.dependencies).sort()).toEqual([
      "@hono/node-server",
      "@modelcontextprotocol/sdk",
      "apca-w3",
      "chokidar",
      "commander",
      "css-tree",
      "culori",
      "diff",
      "entities",
      "esbuild",
      "fflate",
      "fuse.js",
      "get-port",
      "hono",
      "i18next",
      "image-size",
      "ipaddr.js",
      "isbinaryfile",
      "lru-cache",
      "magic-string",
      "marked",
      "microdiff",
      "mime",
      "p-limit",
      "p-queue",
      "parse5",
      "proper-lockfile",
      "svg-pathdata",
      "transformation-matrix",
      "zod",
    ]);
    expect(Object.keys(pkg.optionalDependencies ?? {}).sort()).toEqual(["sharp"]);
    expect(pkg.scripts.build).toMatch(/^esbuild server\/cli\.ts --bundle .*--outfile=bin\/notes\.mjs/);
    expect(pkg.scripts.build).toContain("--outfile=bin/cold-check.mjs");
    expect(pkg.scripts.build).toContain("--outfile=bin/cold-export.mjs");
  });

  it("bundles the CLI from production dependencies and local sources only", async () => {
    const result = await build({ absWorkingDir: root, entryPoints: ["server/cli.ts"], bundle: true, platform: "node", target: "node22", format: "esm", outfile: "bin/notes.mjs", write: false, metafile: true, logLevel: "silent" });
    const allInputs = Object.keys(result.metafile.inputs);
    const languageInputs = allInputs.filter(input => /^(server\/(locales|i18n-server)\.ts|shared\/(i18n\.ts|text\.ts|locales\/))/.test(input));
    expect(languageInputs.sort()).toEqual(["server/i18n-server.ts", "server/locales.ts", "shared/i18n.ts", "shared/locales/en.json", "shared/locales/kit/en.json", "shared/locales/kit/zh-CN.json", "shared/locales/zh-CN.json", "shared/text.ts"]);
    const inputs = allInputs.filter(input => !languageInputs.includes(input));
    const localInputs = inputs.filter(input => packageOf(input) === null).sort();
    expect(localInputs.every(input => input.startsWith("server/") || input.startsWith("shared/"))).toBe(true);
    expect(localInputs).toEqual([
      "server/admin-service.ts",
      "server/admin/board-ops.ts",
      "server/admin/board-ops/helpers.ts",
      "server/admin/board-ops/idea-prompt.ts",
      "server/admin/board-ops/link.ts",
      "server/admin/board-ops/project.ts",
      "server/admin/board-ops/task.ts",
      "server/admin/design-ops.ts",
      "server/admin/migration.ts",
      "server/admin/read-queries.ts",
      "server/admin/read-queries/get-detail.ts",
      "server/admin/read-queries/helpers.ts",
      "server/admin/read-queries/overview.ts",
      "server/admin/read-queries/query.ts",
      "server/agent-cleanup.ts",
      "server/atomic-io.ts",
      "server/auto-project.ts",
      "server/auto-project/classifier.ts",
      "server/auto-project/migration.ts",
      "server/auto-project/timeline-actions.ts",
      "server/canvas/css-var-scan.ts",
      "server/canvas/guide.ts",
      "server/canvas/page-ops.ts",
      "server/canvas/paths.ts",
      "server/canvas/repo.ts",
      "server/canvas/store-core.ts",
      "server/canvas/store.ts",
      "server/canvas/template-registry.ts",
      "server/canvas/tools.ts",
      "server/canvas/workflow-store.ts",
      "server/cli-admin.ts",
      "server/cli-admin/design-commands.ts",
      "server/cli-admin/formatters.ts",
      "server/cli-admin/pm-commands.ts",
      "server/cli.ts",
      "server/cold-loader.ts",
      "server/daemon-rpc.ts",
      "server/db/schema-v2.ts",
      "server/design-library.ts",
      "server/design-library/meta.ts",
      "server/design-library/mutations.ts",
      "server/design-library/paths.ts",
      "server/design-library/snapshots.ts",
      "server/design-library/version-tree.ts",
      "server/dev-agents.ts",
      "server/doctor.ts",
      "server/file-lock.ts",
      "server/gateway/agent-hydration.ts",
      "server/gateway/identity.ts",
      "server/gateway/workspace-hydration.ts",
      "server/links.ts",
      "server/mcp-stdio.ts",
      "server/outbox.ts",
      "server/paseo-host-gateway.ts",
      "server/path-lock.ts",
      "server/projections/design-catalog-projection.ts",
      "server/projections/entity-node-projection.ts",
      "server/projections/portfolio-views.ts",
      "server/projections/space-context-projection.ts",
      "server/prompt-store.ts",
      "server/reconciler.ts",
      "server/reconciler/applier.ts",
      "server/reconciler/deterministic.ts",
      "server/reconciler/evidence.ts",
      "server/reconciler/planner.ts",
      "server/reconciler/types.ts",
      "server/reconciler/verification.ts",
      "server/report-server.ts",
      "server/report-server/config.ts",
      "server/report-server/html-shell.ts",
      "server/report-server/hub-process.ts",
      "server/report-server/live-review.ts",
      "server/report-server/routes.ts",
      "server/report.ts",
      "server/report/export-store.ts",
      "server/report/manifest.ts",
      "server/report/publisher.ts",
      "server/report/types.ts",
      "server/runtime-config.ts",
      "server/sensitive-path.ts",
      "server/services/design-workflow-service.ts",
      "server/services/pool-service.ts",
      "server/services/space-binding-service.ts",
      "server/services/task-design-synergy.ts",
      "server/services/task-service.ts",
      "server/space-store.ts",
      "server/statechart.ts",
      "server/store.ts",
      "server/store/hierarchy.ts",
      "server/store/legacy-cleanup.ts",
      "server/store/operations.ts",
      "server/store/schema.ts",
      "server/store/search.ts",
      "server/store/summaries.ts",
      "server/taxonomy.ts",
      "server/timeout.ts",
      "server/unified-db.ts",
      "server/workspace-sync.ts",
      "server/workspace-titles.ts",
      "shared/admin-contract.ts",
      "shared/authority-refs.ts",
      "shared/canvas/boot-script.ts",
      "shared/canvas/design.ts",
      "shared/canvas/generated/share-runtime-source.ts",
      "shared/canvas/intent.ts",
      "shared/canvas/runtime-constants.ts",
      "shared/canvas/themes.ts",
      "shared/canvas/tweaks.ts",
      "shared/canvas/workflow-presenter.ts",
      "shared/design-share-html.ts",
      "shared/design-share/payload.ts",
      "shared/design-share/styles.ts",
      "shared/design-share/template.ts",
      "shared/display-labels.ts",
      "shared/entity-graph-schema.ts",
      "shared/html-utils.ts",
      "shared/links.ts",
      "shared/organize.ts",
      "shared/precision-tokens.ts",
      "shared/prompts-schema.ts",
      "shared/report-schema.ts",
      "shared/report.ts",
      "shared/schema.ts",
      "shared/share-hub-html.ts",
      "shared/space-checklist-schema.ts",
      "shared/spaces-schema.ts",
      "shared/taxonomy-schema.ts",
      "shared/tree.ts",
    ]);
    const bundledPackages = [...new Set(inputs.map(packageOf).filter(Boolean))].sort();
    expect(bundledPackages.some(pkg => pkg?.startsWith("@getpaseo/"))).toBe(false);
    expect(bundledPackages).toEqual([
      "@hono/node-server",
      "@modelcontextprotocol/sdk",
      "ajv",
      "ajv-formats",
      "commander",
      "entities",
      "fast-deep-equal",
      "fast-uri",
      "get-port",
      "graceful-fs",
      "hono",
      "i18next",
      "ipaddr.js",
      "json-schema-traverse",
      "lru-cache",
      "marked",
      "mime",
      "p-limit",
      "p-queue",
      "parse5",
      "proper-lockfile",
      "retry",
      "signal-exit",
      "yocto-queue",
      "zod",
      "zod-to-json-schema",
    ]);
  });

  it("bundles cold-check.mjs and cold-export.mjs from production dependencies and local sources only", async () => {
    for (const [entry, outfile] of [
      ["server/cold-check-entry.ts", "bin/cold-check.mjs"],
      ["server/cold-export-entry.ts", "bin/cold-export.mjs"],
    ] as const) {
      const result = await build({
        absWorkingDir: root,
        entryPoints: [entry],
        bundle: true,
        platform: "node",
        target: "node22",
        format: "esm",
        outfile,
        external: ["@getpaseo/plugin", "@getpaseo/plugin/*", "sharp"],
        write: false,
        metafile: true,
        logLevel: "silent",
      });
      const allInputs = Object.keys(result.metafile.inputs);
      const localInputs = allInputs.filter(input => packageOf(input) === null);
      expect(localInputs.every(input => input.startsWith("server/") || input.startsWith("shared/"))).toBe(true);
      const bundledPackages = [...new Set(allInputs.map(packageOf).filter(Boolean))];
      expect(bundledPackages.some(pkg => pkg?.startsWith("@getpaseo/"))).toBe(false);
      expect(bundledPackages.some(pkg => /^(react|react-dom|react-native)$/.test(pkg ?? ""))).toBe(false);

      // P0-1 guard: emitted cold ESM bundles MUST NOT retain any external `@getpaseo/*` imports
      // (devDependencies are omitted in production `npm ci --omit=dev` installs).
      const outputExternals = new Set<string>();
      for (const out of Object.values(result.metafile.outputs)) {
        for (const imp of out.imports) if (imp.external) outputExternals.add(imp.path);
      }
      expect(
        [...outputExternals].filter(dep => !isBuiltin(dep) && dep !== "sharp"),
        `${outfile} emitted unexpected external imports (devDependencies break npm ci --omit=dev)`,
      ).toEqual([]);
    }
  });

  it("keeps index.server.ts CJS compile bundle under 3.20 MiB and free of statically bundled cold packages", async () => {
    const result = await build({
      absWorkingDir: root,
      entryPoints: ["index.server.ts"],
      bundle: true,
      platform: "node",
      target: "node22",
      format: "cjs",
      external: ["@getpaseo/plugin", "@getpaseo/plugin/*", "node:*", "sharp"],
      write: false,
      metafile: true,
      logLevel: "silent",
    });
    const bytes = result.outputFiles[0]!.contents.byteLength;
    expect(bytes).toBeLessThanOrEqual(3_355_443);

    const bundledPackages = new Set(Object.keys(result.metafile.inputs).map(packageOf).filter(Boolean));
    const forbiddenColdPackages = [
      "parse5",
      "css-tree",
      "culori",
      "apca-w3",
      "svg-pathdata",
      "transformation-matrix",
      "marked",
      "fflate",
      "hono",
      "@hono/node-server",
    ];
    for (const pkg of forbiddenColdPackages) {
      expect(bundledPackages.has(pkg), `index.server.ts must not statically bundle cold package "${pkg}"`).toBe(false);
    }
  });

  it("pins the Paseo SDK to the manifest minimum and resolves every package from the public registry", async () => {
    const manifest = await json("paseo-plugin.json"), pkg = await json("package.json"), lock = await json("package-lock.json");
    const minimum = /^>=(\d+\.\d+\.\d+)$/.exec(manifest.requirements.paseo)?.[1];
    expect(minimum).toBe("0.22.0");
    expect(manifest.requirements.app).toBe(">=0.22.0");
    expect(manifest.name).toBe("Paseo Project Notes");
    expect(manifest.description).toEqual(expect.any(String));
    expect(manifest.description.length).toBeGreaterThan(20);
    expect(manifest.description).not.toMatch(/[\u4e00-\u9fff]/);
    expect(manifest.translations?.["zh-CN"]).toMatchObject({ name: "项目", description: expect.any(String) });
    expect(manifest.translations?.["zh-CN"]?.description).toMatch(/[\u4e00-\u9fff]/);
    expect(manifest.translations?.["zh-CN"]?.description).not.toMatch(/模块|完成即归档/);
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
    const localizedMedia = Object.values((manifest.translations ?? {}) as Record<string, { media?: string[] }>).flatMap(entry => entry.media ?? []);
    for (const file of [...manifest.media, ...localizedMedia]) {
      expect(file).toMatch(/^assets\/[\w-]+\.png$/);
      const bytes = await readFile(join(root, file));
      expect(bytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      expect(bytes.byteLength).toBeLessThan(400_000);
    }
  });

  it("keeps OVERVIEW.md and OVERVIEW.zh-CN.md compliant with Paseo Registry listing rules", async () => {
    const overview = await readFile(join(root, "OVERVIEW.md"), "utf8");
    const overviewZh = await readFile(join(root, "OVERVIEW.zh-CN.md"), "utf8");
    const forbiddenCommands = [/\bnpm\s+install\b/i, /\bnpm\s+ci\b/i, /\bnpm\s+i\b/i, /\bpaseo\s+plugin\s+add\b/i];
    for (const pattern of forbiddenCommands) {
      expect(overview, `OVERVIEW.md must not match ${pattern}`).not.toMatch(pattern);
      expect(overviewZh, `OVERVIEW.zh-CN.md must not match ${pattern}`).not.toMatch(pattern);
    }
    expect(overview).toContain("boards/boards.sqlite");
    expect(overview).not.toContain("locales/templates/");
    expect(overview).not.toContain("Settings → Plugins → Project Notes → Language");
    expect(overviewZh).toContain("boards/boards.sqlite");
    expect(overviewZh).not.toContain("设置 → 插件 → 项目 → 语言");
  });

  it("keeps index.client.tsx and every client chunk strictly within Paseo host module allowlist", async () => {
    const allowed = new Set([
      "@getpaseo/plugin",
      "@getpaseo/plugin/client",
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
    expect(entryExternals.has("@getpaseo/plugin/client/react-native")).toBe(false);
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

    const pnCoreAllowed = new Set(Object.keys((await json("shared/pn-core-manifest.json")) as Record<string, string>));
    const pnCanvasSharedAllowed = new Set(Object.keys((await json("shared/pn-canvas-shared-manifest.json")) as Record<string, string>));
    const canvasSharedConsumers = new Set(["canvas", "design-desktop", "design-desktop-modes", "design-mobile"]);

    const chunks: Array<{ name: string }> = await json("client-chunks.json");
    for (const chunk of chunks) {
      const bundle = await readFile(join(root, "server", "generated", `${chunk.name}-chunk.txt`), "utf8");
      const requires = [...new Set([...bundle.matchAll(/require\("([^"]+)"\)/g)].map(match => match[1]!))];
      expect(requires, `chunk "${chunk.name}" must not import deprecated @getpaseo/plugin/client/react-native`).not.toContain("@getpaseo/plugin/client/react-native");
      const chunkAllowed = new Set([
        ...allowed,
        ...pnCoreAllowed,
        ...(canvasSharedConsumers.has(chunk.name) ? pnCanvasSharedAllowed : []),
      ]);
      expect(
        requires.filter(dep => !chunkAllowed.has(dep)),
        `chunk "${chunk.name}" required unexpected external module`,
      ).toEqual([]);
    }
  });

  it("keeps index.server.ts isolated from client/ and React modules", async () => {
    const serverEntry = await build({
      absWorkingDir: root,
      entryPoints: ["index.server.ts"],
      bundle: true,
      platform: "node",
      target: "node22",
      format: "esm",
      packages: "external",
      write: false,
      metafile: true,
      logLevel: "silent",
    });
    const localInputs = Object.keys(serverEntry.metafile.inputs).filter(input => packageOf(input) === null);
    expect(localInputs.filter(input => input.startsWith("client/"))).toEqual([]);
    expect(localInputs.filter(input => input.startsWith("server/generated/") && input.endsWith("-chunk.txt"))).toEqual([]);
    expect(localInputs.every(input => input === "index.server.ts" || input.startsWith("server/") || input.startsWith("shared/"))).toBe(true);
    expect(localInputs).toEqual(expect.arrayContaining([
      "server/unified-db.ts",
      "server/outbox.ts",
      "server/statechart.ts",
      "server/launch-store.ts",
    ]));
    const externals = new Set<string>();
    for (const out of Object.values(serverEntry.metafile.outputs)) {
      for (const imp of out.imports) if (imp.external) externals.add(imp.path);
    }
    expect([...externals].filter(dep => /^(react|react-dom|react-native)(\/|$)/.test(dep))).toEqual([]);
  });

  it("resolves pluginDataRoot directly under plugin-data/paseo-project-notes", () => {
    expect(pluginDataRoot({ PASEO_HOME: "/srv/paseo" })).toBe("/srv/paseo/plugin-data/paseo-project-notes");
  });

  it("exports resolveHubBuildHash and ensures built bin/notes.mjs is not older than core server report entrypoints", async () => {
    expect(resolveHubBuildHash(join(root, "nonexistent-cli-bundle.mjs"))).toBe("dev");
    const pkgHash = resolveHubBuildHash(join(root, "package.json"));
    expect(pkgHash).toMatch(/^[a-f0-9]{16}$/);

    // Skip mtime check in clean CI checkouts where `bin/notes.mjs` has not been built yet.
    const cliBin = join(root, "bin", "notes.mjs");
    if (existsSync(cliBin)) {
      const cliHash = resolveHubBuildHash(cliBin);
      expect(cliHash).toMatch(/^[a-f0-9]{16}$/);
      expect(cliHash).not.toBe("dev");
      const cliStat = await stat(cliBin);
      const htmlShellStat = await stat(join(root, "server", "report-server", "html-shell.ts"));
      expect(
        cliStat.mtimeMs,
        'bin/notes.mjs is older than server/report-server/html-shell.ts; run "npm run build" to refresh the bundled CLI',
      ).toBeGreaterThanOrEqual(htmlShellStat.mtimeMs);
    }
  });
});
