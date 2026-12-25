import { expect, test, type Page } from "@playwright/test";

// Main flows against the fixture preview (npm run test:ui). RPCs are in-memory; __notesCalls records every call.
type Call = { method: string; input: any };
declare global { var __notesCalls: Call[]; var __notesToasts: { message: string }[]; var __clipboard: string | null; var __notesNavigation: unknown[] }

let problems: string[] = [];
const watchedPages = new WeakSet<Page>();
test.beforeEach(() => { problems = []; });
async function open(page: Page, query = "", options: { onboarded?: boolean } = {}) {
  if (!watchedPages.has(page)) {
    watchedPages.add(page);
    page.on("pageerror", error => problems.push(error.message));
    page.on("console", message => { if (message.type() === "error" || message.type() === "warning") problems.push(message.text()); });
  }
  // Every flow except the first-run guide case starts as a returning user (guard sandboxed srcdoc iframes).
  if (options.onboarded !== false) await page.addInitScript(() => { if (window.top === window) { try { localStorage.setItem("project-notes.onboarded", "1"); } catch {} } });
  await page.goto(`/?chrome=0${query}`);
}
const calls = (page: Page) => page.evaluate(() => globalThis.__notesCalls.map(({ method, input }) => ({ method, input })));
const writes = async (page: Page) => (await calls(page)).filter(call => call.method === "project-notes.write");
const toasts = (page: Page) => page.evaluate(() => globalThis.__notesToasts.map(toast => toast.message));
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
test.afterEach(() => { expect(problems).toEqual([]); });

test("onboarding: first run shows the guide on an empty board, skipping remembers it, and returning boards stay clean", async ({ page }) => {
  // Returning users with existing tasks/pools are never ambushed by onboarding on a fresh browser.
  await open(page, "", { onboarded: false });
  await expect.poll(() => page.evaluate(() => localStorage.getItem("project-notes.onboarded"))).toBe("1");
  await expect(page.getByRole("dialog", { name: "首次使用引导" })).toHaveCount(0);

  // Brand-new empty install still gets the two-step onboarding guide.
  await page.evaluate(() => localStorage.removeItem("project-notes.onboarded"));
  await open(page, "&scenario=empty", { onboarded: false });
  const dialog = page.getByRole("dialog", { name: "首次使用引导" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "先看看板", exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(await page.evaluate(() => localStorage.getItem("project-notes.onboarded"))).toBe("1");
  await page.reload();
  await expect(page.getByRole("dialog", { name: "首次使用引导" })).toHaveCount(0);
});

test("create: 保存 stays enabled with body only and derives the title", async ({ page }) => {
  await open(page);
  await button(page, "新建任务").click();
  const dialog = page.getByRole("dialog", { name: "新建任务" });
  const save = dialog.getByRole("button", { name: "创建", exact: true });
  await expect(save).toBeDisabled();
  await expect(dialog.getByRole("textbox", { name: "标题" })).toHaveAttribute("placeholder", "留空自动取正文首行");
  await expect(dialog.getByRole("button", { name: "AI 整理", exact: true })).toHaveCount(0);
  await dialog.getByRole("textbox", { name: "正文" }).fill("整理周报");
  await expect(save).toBeEnabled();
  await save.click();
  await expect(dialog).toBeHidden();
  await expect(button(page, "整理周报")).toBeVisible();
  const created = await writes(page);
  expect(created).toHaveLength(1);
  expect(created[0]!.input.operation.fields).toMatchObject({ kind: "task", status: "todo", title: "整理周报", body: "整理周报", workType: "chore", priority: "normal", pinned: false });
  expect(await toasts(page)).toContain("已保存");
});

test("create: 创建并开始 writes a doing task and starts it without launch settings", async ({ page }) => {
  await open(page);
  await button(page, "新建任务").click();
  const dialog = page.getByRole("dialog", { name: "新建任务" });
  await expect(dialog.getByText("web-app", { exact: true }).first()).toBeVisible();
  await dialog.getByRole("textbox", { name: "正文" }).fill("登录页点击提交没有反应，需要修复");
  await dialog.getByRole("button", { name: "创建并开始", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("dialog", { name: "开始处理" })).toHaveCount(0);
  await expect.poll(async () => (await calls(page)).filter(call => call.method === "project-notes.orchestrate").length).toBe(1);
  const created = (await writes(page))[0]!.input.operation.fields;
  expect(created).toMatchObject({ status: "doing", repoId: "prj_web", body: "登录页点击提交没有反应，需要修复" });
});

test("create: a new card stays visible under an active type filter when created from the filter bar", async ({ page }) => {
  await open(page);
  await page.getByTestId("filter-worktype-requirement").click();
  await button(page, "新建任务").click();
  const dialog = page.getByRole("dialog", { name: "新建任务" });
  await dialog.getByRole("textbox", { name: "正文" }).fill("补充导出进度提示");
  await dialog.getByRole("button", { name: "创建", exact: true }).click();
  await expect(button(page, "补充导出进度提示")).toBeVisible();
});

test("detail: meta sits above the body, the mixed action box is gone, and the more menu holds the secondary actions", async ({ page }, info) => {
  await open(page);
  await button(page, "弱网时给购物车加上重试提示").click();
  const scope = info.project.name === "mobile" ? page : page.getByRole("dialog", { name: "任务详情" });
  const body = scope.getByText(/手机网络差时提交偶尔 30 秒超时/).last();
  const meta = scope.getByTestId("detail-meta");
  const [metaBox, bodyBox] = await Promise.all([meta.boundingBox(), body.boundingBox()]);
  expect(metaBox!.y).toBeLessThan(bodyBox!.y);
  await expect(scope.getByTestId("detail-properties")).toHaveCount(0);
  await expect(meta.getByText("Web 应用", { exact: true })).toBeVisible();
  await expect(meta.getByText("已置顶", { exact: true })).toHaveCount(0);
  await expect(meta.getByText("重点", { exact: true })).toHaveCount(0);
  await scope.getByRole("button", { name: "归属项目：Web 应用", exact: true }).click();
  const moveDialog = page.getByRole("dialog", { name: "移动到项目" });
  await expect(moveDialog).toBeVisible();
  await moveDialog.getByRole("button", { name: "取消", exact: true }).click();
  await expect(scope.getByRole("button", { name: "取消置顶", exact: true })).toBeVisible();
  await expect(scope.getByRole("button", { name: "取消重点", exact: true })).toBeVisible();
  await scope.getByRole("button", { name: "更多", exact: true }).click();
  const menu = page.getByRole("dialog", { name: "更多" });
  for (const name of ["复制内容", "移动到项目", "移入回收站"]) {
    await expect(menu.getByRole("button", { name, exact: true })).toBeVisible();
  }
  await expect(menu.getByRole("button", { name: "取消置顶", exact: true })).toHaveCount(0);
  await expect(menu.getByRole("button", { name: "取消重点", exact: true })).toHaveCount(0);
});

test("create: the form stays minimal on every width with an inline Agent picker", async ({ page }) => {
  await open(page);
  await button(page, "新建任务").click();
  const dialog = page.getByRole("dialog", { name: "新建任务" });
  await expect(dialog.getByText("截止日期", { exact: true })).toHaveCount(0);
  await expect(dialog.getByText("标签", { exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "更多选项", exact: true })).toHaveCount(0);
  await expect(dialog.getByText("执行 Agent", { exact: true })).toBeVisible();
  await expect(dialog.getByText("默认（跟随 Paseo）", { exact: true })).toBeVisible();
});

test("create: a bug report in the body is filed as a bug with high priority", async ({ page }) => {
  await open(page);
  await button(page, "新建任务").click();
  const dialog = page.getByRole("dialog", { name: "新建任务" });
  await dialog.getByRole("textbox", { name: "正文" }).fill("修复登录页崩溃");
  await dialog.getByRole("button", { name: "创建", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(button(page, "修复登录页崩溃")).toBeVisible();
  const created = (await writes(page))[0]!.input.operation.fields;
  expect(created).toMatchObject({ title: "修复登录页崩溃", body: "修复登录页崩溃", workType: "bug", priority: "high", status: "todo" });
});

test("edit: from the detail sheet, one update with the item's revision, back to the detail", async ({ page }, info) => {
  await open(page);
  await button(page, "整理 2.0 迁移后的发布清单").click();
  await button(page, "编辑").click();
  const dialog = page.getByRole("dialog", { name: "编辑任务" });
  await expect(dialog.getByRole("button", { name: /不可更改/ })).toHaveCount(0);
  await expect(dialog.getByText("截止日期", { exact: true })).toHaveCount(0);
  await expect(dialog.getByText("标签", { exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("tablist", { name: "状态", exact: true })).toBeVisible();
  await dialog.getByRole("textbox", { name: "标题" }).fill("整理 2.0 迁移后的发布清单与回滚步骤");
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  if (info.project.name === "mobile") await expect(page.getByText("整理 2.0 迁移后的发布清单与回滚步骤", { exact: true }).first()).toBeVisible();
  else await expect(page.getByRole("dialog", { name: "任务详情" }).getByText("整理 2.0 迁移后的发布清单与回滚步骤", { exact: true })).toBeVisible();
  const updated = await writes(page);
  expect(updated).toHaveLength(1);
  expect(updated[0]!.input.operation).toMatchObject({ type: "update", expectedRevision: 1, fields: { title: "整理 2.0 迁移后的发布清单与回滚步骤", kind: "task", status: "todo" } });
});

test("status: card glyphs are read-only and marking a task done in detail requires confirmation", async ({ page }) => {
  await open(page);
  await expect(page.getByRole("button", { name: /移到进行中|移到已完成/ })).toHaveCount(0);
  await button(page, "整理 2.0 迁移后的发布清单").click();
  await page.getByRole("tablist", { name: "状态", exact: true }).getByRole("tab", { name: "进行中", exact: true }).click();
  await expect.poll(async () => (await writes(page)).length).toBe(1);
  expect((await writes(page))[0]!.input.operation).toMatchObject({ expectedRevision: 1, fields: { status: "doing" } });
  await page.getByRole("tablist", { name: "状态", exact: true }).getByRole("tab", { name: "已完成", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "确认标记完成" })).toBeVisible();
  expect(await writes(page)).toHaveLength(1);
  await page.getByTestId("confirm-done-submit").click();
  await expect.poll(async () => (await writes(page)).length).toBe(2);
  expect((await writes(page))[1]!.input.operation).toMatchObject({ expectedRevision: 2, fields: { status: "done" } });
});

test("delete moves the note to 回收站 in one write; 恢复 brings it back", async ({ page }, info) => {
  await open(page);
  await button(page, "复核 checkout-service 压测报告").click();
  await (info.project.name === "mobile" ? page : page.getByRole("dialog", { name: "任务详情" })).getByRole("button", { name: "更多", exact: true }).click();
  await button(page, "移入回收站").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(button(page, "复核 checkout-service 压测报告")).toHaveCount(0);
  expect(await toasts(page)).toContain("已移到回收站");
  if ((page.viewportSize()?.width ?? 0) < 720) await button(page, "更多操作").click();
  await button(page, "已完成").click();
  await page.getByRole("tab", { name: /^回收站/ }).click();
  await button(page, "恢复：复核 checkout-service 压测报告").click();
  await expect(button(page, "恢复：复核 checkout-service 压测报告")).toHaveCount(0);
  await page.getByRole("dialog", { name: "归档与回收站" }).getByRole("button", { name: "关闭", exact: true }).last().click();
  await expect(button(page, "复核 checkout-service 压测报告")).toBeVisible();
  expect((await writes(page)).map(call => call.input.operation)).toEqual([
    expect.objectContaining({ type: "delete", expectedRevision: 1 }), expect.objectContaining({ type: "restore", expectedRevision: 2 }),
  ]);
});

test("copy: a prompt row copies its body without any RPC", async ({ page }, info) => {
  await open(page);
  if (info.project.name === "mobile") { await button(page, "内容类型").click(); await page.getByRole("button", { name: /^指令 \(\d+\)$/ }).click(); }
  else await page.getByRole("button", { name: /^指令/ }).click();
  const before = (await calls(page)).length;
  await button(page, "复制：排查线上告警").click();
  expect(await page.evaluate(() => globalThis.__clipboard)).toBe("你是值班工程师。先确认影响面（哪些服务、多少请求、从何时开始），再给出最可能的三个原因和各自的验证命令。只做只读操作，不要改配置。");
  expect(await toasts(page)).toContain("已复制");
  expect((await calls(page)).slice(before).filter(call => call.method !== "project-notes.dashboard")).toEqual([]);
});

test("orchestrate: one click hands the task to a session with stage-verb CTA", async ({ page }, info) => {
  await open(page);
  await button(page, "整理 2.0 迁移后的发布清单").click();
  const scope = info.project.name === "mobile" ? page.getByTestId("compact-detail") : page.getByRole("dialog", { name: "任务详情" });
  await scope.getByRole("button", { name: "开始处理", exact: true }).click();
  await expect.poll(() => toasts(page)).toContain("已开始处理，进度看这条会话");
  const orchestrations = (await calls(page)).filter(call => call.method === "project-notes.orchestrate");
  expect(orchestrations).toHaveLength(1);
  expect(orchestrations[0]!.input).toMatchObject({ sourceProjectId: "prj_web", projectId: "prj_web" });
  expect((await calls(page)).some(call => call.method === "project-notes.launch")).toBe(false);
});


test("library: a pool filters its tasks and a new task is filed there", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "the pool filter chips live in the desktop filter bar");
  await open(page);
  await page.getByTestId("filter-pool-list").getByRole("button", { name: /^Web 应用/ }).click();
  await expect(button(page, "弱网时给购物车加上重试提示")).toBeVisible();
  await expect(button(page, "复核 checkout-service 压测报告")).toHaveCount(0);
  await button(page, "新建任务").click();
  const dialog = page.getByRole("dialog", { name: /Web 应用/ });
  await expect(dialog.getByText("Web 应用", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("检查项")).toHaveCount(0);
});

test("library: a pool name follows the typed Chinese text and creates the pool", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "the pool manager opens from the desktop filter bar");
  await open(page);
  await page.getByTestId("filter-manage-pools").click();
  const manager = page.getByRole("dialog", { name: "项目管理" });
  await manager.getByRole("button", { name: "新建项目", exact: true }).click();
  const field = manager.getByRole("textbox", { name: "项目名称" });
  await field.pressSequentially("中文项目");
  await expect(field).toHaveValue("中文项目");
  await manager.getByRole("button", { name: "创建项目", exact: true }).click();
  await expect(manager.getByText("中文项目", { exact: true }).first()).toBeVisible();
  const writes = (await calls(page)).filter(call => call.method === "project-notes.taxonomy.write");
  expect(writes.at(-1)!.input).toMatchObject({ operation: { type: "pool.create", name: "中文项目" } });
});

test("layout: first item near the top and no horizontal overflow", async ({ page }, info) => {
  await open(page);
  const phone = info.project.name === "mobile";
  await expect(page.getByTestId("needs-you-strip")).toBeVisible();
  const first = button(page, phone ? "重写 infra-monitor 的告警分级" : "弱网时给购物车加上重试提示");
  await expect(first).toBeVisible();
  expect((await first.boundingBox())!.y).toBeLessThanOrEqual(phone ? 245 : 230);
  // Evaluated as a string: this tsconfig has no DOM lib.
  expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth && document.getElementById('root').scrollWidth <= innerWidth")).toBe(true);
});

test("phone: status tabs page through 进行中 / 待办 / 已完成 on tinted grounds", async ({ page }, info) => {
  test.skip(info.project.name !== "mobile", "phone layout only");
  await open(page);
  const tabs = page.getByRole("tablist", { name: "任务状态" });
  const doing = tabs.getByRole("tab", { name: /^进行中/ }), todo = tabs.getByRole("tab", { name: /^待办/ }), done = tabs.getByRole("tab", { name: /^已完成/ });
  await expect(doing).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("status-pager")).toBeVisible();
  await todo.click();
  await expect(todo).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => page.evaluate("document.querySelector('[data-testid=\"status-pager\"]').scrollLeft")).toBeGreaterThan(0);
  // Each status keeps its own light ground, so a page says which column it is.
  const grounds = await page.evaluate("['进行中', '待办', '已完成'].map(name => getComputedStyle([...document.querySelectorAll('[role=\"tab\"]')].find(tab => tab.getAttribute('aria-label') === name)).backgroundColor)");
  expect(new Set(grounds as string[]).size).toBe(3);
  await done.click();
  await expect(done).toHaveAttribute("aria-selected", "true");
  // The filter bar sits directly below the toolbar by default and collapses/expands from the filter button.
  await expect(page.getByTestId("filter-bar")).toBeVisible();
  await expect(page.getByTestId("filter-pool-all")).toBeVisible();
  await expect(page.getByTestId("quick-needs")).toBeVisible();
  await expect(page.getByTestId("filter-worktype-bug")).toBeVisible();
  await expect(page.getByTestId("filter-priority-high")).toBeVisible();
  await button(page, "筛选").click();
  await expect(page.getByTestId("filter-bar")).toHaveCount(0);
  await button(page, "筛选").click();
  await expect(page.getByTestId("filter-bar")).toBeVisible();
});

test("design gallery: project view shows a square gallery, status filters, search and card actions", async ({ page }, info) => {
  await open(page, "&view=design");
  const desktop = info.project.name === "desktop";
  if (desktop) {
    await expect(page.getByRole("tab", { name: /^设计/ })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("tab", { name: "全部 6", exact: true })).toBeVisible();
    await expect(button(page, "打开设计白板：核心链路架构")).toBeVisible();
    await expect(button(page, "打开设计白板：统一登录失败提示")).toHaveCount(0);
    await page.getByRole("tab", { name: "已确认 1", exact: true }).click();
    await expect(button(page, "打开设计白板：核心链路架构")).toBeVisible();
    await expect(button(page, "打开设计白板：结果页改版")).toHaveCount(0);
    await page.getByRole("tab", { name: "已落地 1", exact: true }).click();
    await expect(button(page, "打开设计白板：项目插件全端体验重构")).toBeVisible();
    await expect(button(page, "打开设计白板：核心链路架构")).toHaveCount(0);
    await expect(page.getByRole("tab", { name: "施工中 1", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "对账校准", exact: true })).toBeVisible();
    await page.getByRole("tab", { name: "全部 6", exact: true }).click();
    await page.getByRole("textbox", { name: "搜索设计、摘要、画板" }).fill("链路");
    await expect(button(page, "打开设计白板：核心链路架构")).toBeVisible();
    await expect(button(page, "打开设计白板：项目插件全端体验重构")).toHaveCount(0);
    await page.getByRole("textbox", { name: "搜索设计、摘要、画板" }).fill("");
    await page.getByTestId("filter-pool-list").getByRole("button", { name: /^Web 应用/ }).click();
    await expect(page.getByRole("tab", { name: "全部 2", exact: true })).toBeVisible();
    await expect(button(page, "打开设计白板：项目插件全端体验重构")).toHaveCount(0);
  } else {
    await expect(button(page, "新建设计")).toBeVisible();
    await button(page, "内容类型").click();
    await expect(page.getByRole("button", { name: /^任务 \(\d+\)$/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /^设计 \(\d+\)$/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /^灵感 \(\d+\)$/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /^指令 \(\d+\)$/ })).toBeVisible();
    await page.getByRole("button", { name: /^设计 \(\d+\)$/ }).click();
    await expect(page.getByTestId("filter-bar")).toBeVisible();
    await expect(page.getByTestId("filter-pool-all")).toBeVisible();
    await expect(page.getByTestId("filter-worktype-bug")).toHaveCount(0);
    await expect(page.getByTestId("filter-priority-high")).toHaveCount(0);
  }
  await button(page, "更多操作：核心链路架构").click();
  await expect(page.getByRole("button", { name: "打开画布", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "重命名", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "关联任务", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "存储与保留", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "分享", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "更改归属项目", exact: true }).click();
  await page.getByRole("button", { name: "管理平台", exact: true }).click();
  await expect.poll(async () => (await calls(page)).filter(call => call.method === "project-notes.design-library.update-meta").length).toBe(1);
  expect((await calls(page)).at(-1)!.input).toMatchObject({ key: "note-preview-3", slug: "flow", poolId: "prj_checkout" });
  await expect.poll(() => toasts(page)).toContain("设计信息已更新");
  if (desktop) {
    await page.getByTestId("filter-pool-all").click();
  }
  await expect(button(page, "打开设计白板：核心链路架构")).toBeVisible();
});

test("design gallery: deleting a card confirms inline inside one modal", async ({ page }) => {
  await open(page, "&view=design");
  await button(page, "更多操作：导出面板独立探索").click();
  await page.getByRole("button", { name: "删除设计", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(1);
  await page.getByRole("button", { name: "确认删除", exact: true }).click();
  await expect.poll(async () => (await calls(page)).filter(call => call.method === "project-notes.design-library.clean").length).toBe(1);
  await expect(button(page, "打开设计白板：导出面板独立探索")).toHaveCount(0);
  await expect.poll(() => toasts(page)).toContain("设计已删除");
});

test("design gallery: new design submits a brief and starts a design agent", async ({ page }) => {
  await open(page, "&view=design");
  await button(page, "新建设计").click();
  const dialog = page.getByRole("dialog", { name: "新建设计" });
  await dialog.getByRole("textbox", { name: "你想让 Agent 设计什么？" }).fill("设计错题本导出 PDF 的手机端流程");
  await dialog.getByRole("button", { name: "让 Agent 开始设计", exact: true }).click();
  await expect.poll(async () => (await calls(page)).filter(call => call.method === "project-notes.design-library.start-design").length).toBe(1);
  expect((await calls(page)).at(-1)!.input).toMatchObject({ brief: "设计错题本导出 PDF 的手机端流程" });
  await expect.poll(() => toasts(page)).toContain("已启动设计会话，进度看这条会话");
});

test("design gallery: a card tap opens the full canvas and closing returns to the gallery", async ({ page }, info) => {
  test.skip(info.project.name !== "mobile", "the phone fullscreen canvas path");
  await open(page, "&view=design");
  await button(page, "打开设计白板：核心链路架构").click();
  await expect(page.getByRole("button", { name: "返回" })).toBeVisible();
  await page.getByRole("button", { name: "返回" }).click();
  await expect(button(page, "打开设计白板：核心链路架构")).toBeVisible();
});

test("more menu: project settings is gone", async ({ page }, info) => {
  await open(page);
  if (info.project.name === "mobile") await button(page, "更多操作").click();
  else await page.getByRole("button", { name: "更多操作" }).click();
  await expect(page.getByRole("button", { name: "项目设置" })).toHaveCount(0);
});

test("sessions: a note's launch history starts a new session", async ({ page }) => {
  await open(page);
  await button(page, "重写 infra-monitor 的告警分级").click();
  const history = page.getByTestId("launch-history");
  await expect(history).toBeVisible();
  await expect(history.getByText("会话记录 · 1", { exact: true })).toBeVisible();
  await history.getByRole("button", { name: "新建会话" }).click();
  await expect.poll(async () => (await calls(page)).filter(call => call.method === "project-notes.orchestrate").length).toBe(1);
});

test("sessions: an ended session offers restart and an archived one restores with feedback", async ({ page }) => {
  await open(page);
  await button(page, "整理 2.0 迁移后的发布清单").click();
  let history = page.getByTestId("launch-history");
  await expect(history.getByText("已结束", { exact: true })).toBeVisible();
  await expect(history.getByRole("button", { name: "重启会话", exact: true })).toBeVisible();
  await expect(history.getByRole("button", { name: "查看对话", exact: true })).toBeVisible();
  await expect(history.getByRole("button", { name: "解除关联", exact: true })).toBeVisible();
  await history.getByRole("button", { name: "重启会话", exact: true }).click();
  await expect.poll(async () => (await calls(page)).filter(call => call.method === "project-notes.orchestrate").length).toBe(1);
  await open(page);
  await button(page, "弱网时给购物车加上重试提示").click();
  history = page.getByTestId("launch-history");
  await expect(history.getByText("已归档", { exact: true })).toBeVisible();
  await expect(history.getByRole("button", { name: "恢复归档", exact: true })).toBeVisible();
  await expect(history.getByRole("button", { name: "查看", exact: true })).toBeVisible();
  await expect(history.getByRole("button", { name: "解除关联", exact: true })).toBeVisible();
  await history.getByRole("button", { name: "恢复归档", exact: true }).click();
  await expect.poll(() => toasts(page)).toContain("已恢复归档会话");
  expect((await calls(page)).some(call => call.method === "project-notes.launch-restore")).toBe(true);
});

test("design gallery: row cards show summaries, copy share link in one click, and manage sharing from card menu", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "one layout check is enough");
  await open(page, "&view=design");
  await expect(page.getByText("梳理请求输入、核心处理与结果页状态机，约定超时降级策略。", { exact: true })).toBeVisible();
  await expect(page.getByTestId("design-share-note-preview-3-flow")).toContainText("分享中");
  await page.getByTestId("design-share-note-preview-3-flow").click();
  await expect.poll(async () => (await calls(page)).filter(call => call.method === "project-notes.report.export").length).toBe(1);
  await button(page, "更多操作：核心链路架构").click();
  await page.getByRole("button", { name: "分享", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "分享设计" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("分享中", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "生成分享链接", exact: true })).toHaveCount(0);
  await dialog.getByRole("button", { name: "停止分享", exact: true }).click();
  await expect.poll(() => toasts(page)).toContain("已停止分享，链接已失效");
});

test("share manager: lists only active shares, has no global export form, and stops immediately", async ({ page }, info) => {
  await open(page);
  const more = info.project.name === "mobile" ? button(page, "更多操作") : page.getByRole("button", { name: "更多操作" });
  await more.click();
  await button(page, "分享管理").click();
  const dialog = page.getByRole("dialog", { name: "分享管理" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("1 个进行中", { exact: true })).toBeVisible();
  await expect(dialog.getByText("核心链路架构", { exact: true })).toBeVisible();
  await expect(dialog.getByText("分享中", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "停止分享", exact: true })).toBeVisible();
  await expect(dialog.getByText("整个看板", { exact: true })).toHaveCount(0);
  await expect(dialog.getByText("包含内容", { exact: true })).toHaveCount(0);
  await expect(dialog.getByText("旧导出记录", { exact: true })).toHaveCount(0);
  await dialog.getByRole("button", { name: "停止分享", exact: true }).click();
  await expect(dialog.getByText("当前没有正在分享的设计", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "停止分享", exact: true })).toHaveCount(0);
});

test("back: closing the editor returns to the detail it came from", async ({ page }, info) => {
  await open(page);
  await button(page, "整理 2.0 迁移后的发布清单").click();
  await button(page, "编辑").click();
  const editor = page.getByRole("dialog", { name: "编辑任务" });
  await expect(editor).toBeVisible();
  await editor.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(editor).toBeHidden();
  if (info.project.name === "mobile") await expect(page.getByText("任务详情", { exact: true })).toBeVisible();
  else await expect(page.getByRole("dialog", { name: "任务详情" })).toBeVisible();
});

test("start: 开始处理 hands a prompt to a session without opening the Agent picker", async ({ page }, info) => {
  await open(page);
  if (info.project.name === "mobile") { await button(page, "内容类型").click(); await page.getByRole("button", { name: /^指令 \(\d+\)$/ }).click(); }
  else await page.getByRole("button", { name: /^指令/ }).click();
  await button(page, "写一条 CHANGELOG").click();
  await button(page, "开始处理").click();
  await expect(page.getByRole("dialog", { name: "开始处理" })).toHaveCount(0);
  await expect.poll(async () => (await calls(page)).filter(call => call.method === "project-notes.orchestrate").length).toBe(1);
});

test("launch: minimal execution Agent picker shows Paseo agents, modes and repositories", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "one layout check is enough");
  await open(page);
  await button(page, "更多操作：弱网时给购物车加上重试提示").click();
  await button(page, "选 Agent 启动").click();
  const dialog = page.getByRole("dialog", { name: "选择执行 Agent" });
  await expect(dialog.getByText("弱网时给购物车加上重试提示", { exact: true })).toBeVisible();
  await expect(dialog.getByText("执行 Agent", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "默认（跟随 Paseo）", exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "实现", exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "审查", exact: true })).toBeVisible();
  await expect(dialog.getByText("代码仓库", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "web-app", exact: true })).toBeVisible();
  for (const old of ["工作流", "基础分支", "任务说明", "Space"]) await expect(dialog.getByText(old, { exact: true })).toHaveCount(0);
  await dialog.getByRole("button", { name: "审查", exact: true }).click();
  await dialog.getByRole("tab", { name: "先出设计稿", exact: true }).click();
  const designStart = dialog.getByRole("button", { name: "开始设计", exact: true });
  await expect(designStart).toBeVisible();
  await dialog.getByRole("tab", { name: "直接开始", exact: true }).click();
  const start = dialog.getByRole("button", { name: "开始处理", exact: true });
  await expect(start).toBeVisible();
  const startBox = await start.boundingBox();
  expect(startBox!.y + startBox!.height).toBeLessThanOrEqual(page.viewportSize()!.height);
  await start.click();
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await calls(page)).filter(call => call.method === "project-notes.orchestrate").length).toBe(1);
  const launch = (await calls(page)).filter(call => call.method === "project-notes.orchestrate")[0]!.input;
  expect(launch).toMatchObject({ profileId: "review", repoId: "prj_web" });
});

test("bind: a note links an existing workspace and can unlink it", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "one layout check is enough");
  await open(page);
  await button(page, "弱网时给购物车加上重试提示").click();
  await button(page, "关联工作区").click();
  const dialog = page.getByRole("dialog", { name: "关联工作区" });
  await expect(dialog.getByText("外部工作区", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "关联：外部工作区" }).click();
  await expect(dialog).toBeHidden();
  const scope = page.getByRole("dialog", { name: "任务详情" });
  await expect(scope.getByRole("button", { name: "解除关联", exact: true })).toHaveCount(2);
  await expect(scope.getByText(/已关联/)).toBeVisible();
  await scope.getByRole("button", { name: "解除关联", exact: true }).first().click();
  await expect(scope.getByRole("button", { name: "解除关联", exact: true })).toHaveCount(1);
});

test("back: a phone detail steps back to the board", async ({ page }, info) => {
  test.skip(info.project.name !== "mobile", "the back arrow lives on a phone detail");
  await open(page);
  await page.getByRole("tab", { name: /^待办/ }).click();
  await button(page, "整理 2.0 迁移后的发布清单").click();
  await expect(page.getByText("任务详情", { exact: true })).toBeVisible();
  await button(page, "返回看板").click();
  await expect(button(page, "整理 2.0 迁移后的发布清单")).toBeVisible();
});

test("states: skeleton while loading, a retry when the host is unreachable", async ({ page }) => {
  await open(page, "&scenario=slow");
  await expect(page.getByRole("progressbar", { name: "加载中" }).first()).toBeVisible();
  await expect(button(page, "新建任务")).toBeDisabled();
  await open(page, "&scenario=error");
  await expect(page.getByText("暂时无法读取记录")).toBeVisible();
  await button(page, "重试").click();
  await expect.poll(async () => (await calls(page)).filter(call => call.method === "project-notes.dashboard").length).toBeGreaterThanOrEqual(2);
});

test("design canvas: desktop topbar switches modes and command palette closes on Escape; mobile canvas stays overflow-free", async ({ page }, info) => {
  await open(page, "&view=design");
  await button(page, "打开设计白板：核心链路架构").click();
  if (info.project.name === "desktop") {
    const seg = page.getByTestId("topbar-mode-segment");
    await expect(seg).toBeVisible();
    await page.getByTestId("topbar-command-palette-trigger").click();
    await expect(page.getByTestId("command-palette")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("command-palette")).toHaveCount(0);
    await expect(seg).toBeVisible();
    await seg.getByRole("button", { name: "演讲", exact: true }).click();
    await expect(page.getByTestId("present-viewport-switcher")).toBeVisible();
    await seg.getByRole("button", { name: "演示", exact: true }).click();
    await expect(page.getByTestId("desktop-demo-stage")).toBeVisible();
    await seg.getByRole("button", { name: "白板", exact: true }).click();
    await expect(page.locator(".dc-root")).toBeVisible();
    expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth")).toBe(true);
  } else {
    await expect(page.getByRole("button", { name: "返回" })).toBeVisible();
    expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth && document.getElementById('root').scrollWidth <= innerWidth")).toBe(true);
    await page.getByRole("button", { name: "返回" }).click();
    await expect(button(page, "打开设计白板：核心链路架构")).toBeVisible();
  }
});

test("zero-burden flow: Needs You strip, Active Space checklist tray promote/toggle, auto-flow undo, and zero legacy subtask UI", async ({ page }) => {
  await open(page);
  // 1. Pure blocker Needs You strip renders on a single horizontal row, stays overflow-free, and supports 1-tap clear-all.
  await expect(page.getByTestId("needs-you-strip")).toBeVisible();
  expect(await page.evaluate("document.documentElement.scrollWidth <= innerWidth && document.getElementById('root').scrollWidth <= innerWidth")).toBe(true);
  const clearAllBtn = page.getByTestId("needs-you-clear-all");
  await expect(clearAllBtn).toBeVisible();
  await clearAllBtn.click();
  await expect.poll(async () => (await calls(page)).some(call => call.method === "project-notes.space.dismiss-needs-you")).toBe(true);

  // 2. Active Space Tray expands, toggles an open checklist item, and promotes another into a flat board task.
  await expect(page.getByTestId("active-space-tray")).toBeVisible();
  await page.getByTestId("active-space-tray-toggle").click();
  await expect(page.getByTestId("active-space-tray-body")).toBeVisible();
  await page.getByTestId("tray-promote-chk-rel-1").click();
  await expect.poll(async () => (await calls(page)).some(call => call.method === "project-notes.space.checklist-mutate")).toBe(true);
  await page.getByTestId("tray-check-chk-mon-1").click();
  await page.getByTestId("active-space-tray-toggle").click();
  await expect(page.getByTestId("active-space-tray-body")).toHaveCount(0);

  // 3. Auto-flow card displays summary + one-tap undo that calls undo-auto-transition.
  const undoBtn = page.getByRole("button", { name: "撤回: 重写 infra-monitor 的告警分级" });
  await expect(undoBtn).toBeVisible();
  await undoBtn.click();
  await expect.poll(async () => (await calls(page)).some(call => call.method === "project-notes.task.undo-auto-transition")).toBe(true);

  // 4. Flat task detail has zero legacy parent/subtask chrome.
  await button(page, "排查 release-pipeline 夜间构建偶发失败").click();
  await expect(page.getByTestId("detail-parent-chain")).toHaveCount(0);
  await expect(page.getByTestId("detail-subtasks")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "新建子任务" })).toHaveCount(0);
});
