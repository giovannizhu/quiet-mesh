import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

const networkId = "deadbeef00c0ffee";
const publicRef = "ExampleRef0123456789ab";

async function signInToNetwork(page: Page) {
  await page.goto(`/network/?id=${networkId}`);
  const password = page.getByLabel("网络密码");
  await expect(password).toBeVisible();
  await password.fill("quiet-mesh");
  await page.getByRole("button", { name: "进入成员控制台" }).click();
  await expect(page.getByRole("heading", { name: "成员控制台" })).toBeVisible();
}

test("public directory masks network IDs and alias login never exposes the full ID", async ({ page }) => {
  await page.goto("/");

  await expect(page.getByRole("heading", { name: "选择你的静域" })).toBeVisible();
  await expect(page.getByText("************ffee")).toBeVisible();
  await expect(page.getByText(networkId, { exact: false })).toHaveCount(0);

  const networkLink = page.getByRole("link", { name: /进入网络/u });
  await expect(networkLink).toHaveAttribute("href", `/access/?ref=${publicRef}`);
  await networkLink.click();

  await expect(page.getByText("************ffee")).toBeVisible();
  await expect(page.getByText(networkId, { exact: false })).toHaveCount(0);
  await expect(page).not.toHaveURL(new RegExp(networkId, "u"));

  const password = page.getByLabel("网络密码");
  await expect(password).toHaveAttribute("autocomplete", "current-password");
  await password.fill("not-the-password");
  await page.getByRole("button", { name: "进入成员控制台" }).click();
  await expect(page.locator("#network-login-error")).toContainText("网络不存在、未启用或密码不正确");

  await password.fill("quiet-mesh");
  await page.getByRole("button", { name: "进入成员控制台" }).click();
  await expect(page).toHaveURL(new RegExp(`/network/\\?id=${networkId}$`, "u"));
  await expect(page.getByRole("heading", { name: "成员控制台" })).toBeVisible();
});

test("direct network login handles errors and supports paste-friendly credentials", async ({ page }) => {
  await page.goto(`/network/?id=${networkId}`);

  const password = page.getByLabel("网络密码");
  await expect(password).toHaveAttribute("autocomplete", "current-password");
  await password.fill("not-the-password");
  await page.getByRole("button", { name: "进入成员控制台" }).click();
  await expect(page.locator("#network-login-error")).toContainText("网络不存在、未启用或密码不正确");
  await expect(password).toBeFocused();

  await password.fill("quiet-mesh");
  await page.getByRole("button", { name: "进入成员控制台" }).click();
  await expect(page.getByRole("heading", { name: "成员控制台" })).toBeVisible();
});

test("administrator can register a network and issue a one-time claim link", async ({ page }) => {
  await page.goto("/admin/login/");

  const password = page.getByLabel("管理员密码");
  await expect(password).toHaveAttribute("autocomplete", "current-password");
  await password.fill("not-the-password");
  await page.getByRole("button", { name: "进入注册表" }).click();
  await expect(page.locator("#admin-login-error")).toContainText("密码不正确");

  await password.fill("quiet-admin");
  await page.getByRole("button", { name: "进入注册表" }).click();
  await expect(page.getByRole("heading", { name: "网络注册表" })).toBeVisible();
  await expect(page.getByText("Production", { exact: true })).toBeVisible();

  const addDialog = page.getByRole("dialog", { name: "添加网络" });
  await expect(async () => {
    await page.getByRole("button", { name: "添加网络" }).click();
    await expect(addDialog).toBeVisible({ timeout: 1_000 });
  }).toPass();
  await addDialog.getByLabel("Network ID").fill("0123456789abcdef");
  await addDialog.getByLabel("私有标签").fill("Lab");
  await addDialog.getByRole("button", { name: "添加网络" }).click();

  const lab = page.locator(".admin-network-row").filter({ hasText: "0123456789abcdef" });
  await expect(lab.getByText("Lab", { exact: true })).toBeVisible();
  await expect(lab.getByText("待认领", { exact: true })).toBeVisible();

  await lab.getByRole("button", { name: "生成认领链接" }).click();
  const grantDialog = page.getByRole("dialog", { name: "生成认领链接" });
  await grantDialog.getByLabel("再次输入管理员密码").fill("quiet-admin");
  await grantDialog.getByRole("button", { name: "生成认领链接" }).click();

  const readyDialog = page.getByRole("dialog", { name: "一次性链接已生成" });
  await expect(readyDialog.locator("code")).toContainText("/setup/#token=mock-claim-token");
  await expect(readyDialog.getByText("链接只显示这一次。", { exact: false })).toBeVisible();
});

test("setup claim validates its form and opens the scoped member console", async ({ page }) => {
  await page.goto("/setup/#token=mock-claim-token");

  await expect(page).toHaveURL(/\/setup\/$/u);
  await expect(page.getByRole("heading", { name: "认领私有网络" })).toBeVisible();
  await expect(page.getByText("************ffee")).toBeVisible();

  await page.getByLabel("新网络密码").fill("short");
  await page.getByLabel("确认新密码").fill("short");
  await page.getByRole("button", { name: "认领并验证" }).click();
  await expect(page.locator("#setup-error")).toContainText("密码必须为 12–128 个字符");

  await page.getByLabel("新网络密码").fill("owner-password-2026");
  await page.getByLabel("确认新密码").fill("owner-password-2026");
  await page.getByLabel("BFF HTTPS origin").fill("https://bff.example.test");
  await page.getByLabel("BFF bearer").fill("mock-bearer");
  await page.getByRole("button", { name: "认领并验证" }).click();

  await expect(page).toHaveURL(new RegExp(`/network/\\?id=${networkId}$`, "u"));
  await expect(page.getByRole("heading", { name: "成员控制台" })).toBeVisible();
});

test("approves a pending device with an available fixed IP", async ({ page }) => {
  await signInToNetwork(page);
  await expect(page.getByRole("heading", { name: "待审批" })).toBeVisible();

  const pending = page.locator(".pending-row").filter({ hasText: "a1b2c3d4e5" });
  await pending.getByRole("button", { name: "批准" }).click();
  const dialog = page.getByRole("dialog", { name: "批准设备" });
  await expect(dialog.getByLabel("固定 IP")).toBeEnabled();
  await dialog.getByLabel("固定 IP").fill("192.0.2.30");
  await dialog.getByRole("button", { name: "批准" }).click();

  await expect(page.getByText("当前没有待审批设备。")).toBeVisible();
  await expect(page.getByText("设备已批准。")).toBeVisible();
  const visibleMembers = page.locator(".members-table-wrap:visible, .member-cards:visible");
  await expect(visibleMembers.getByText("192.0.2.30")).toBeVisible();
});

test("keeps drawer diagnostics collapsed, bilingual, and keyboard accessible", async ({ page }) => {
  await signInToNetwork(page);
  await expect(page.getByText("198.51.100.24")).toHaveCount(0);

  const pending = page.locator(".pending-row").filter({ hasText: "a1b2c3d4e5" });
  const pendingTrigger = pending.getByRole("button", { name: "新设备", exact: true });
  await pendingTrigger.click();

  const pendingDrawer = page.getByRole("dialog", { name: "新设备" });
  const pendingDetails = pendingDrawer.locator("details");
  const pendingSummary = pendingDrawer.locator("summary", { hasText: "诊断信息" });
  await expect(pendingDetails).not.toHaveAttribute("open", "");
  await pendingSummary.focus();
  await page.keyboard.press("Enter");
  await expect(pendingDetails).toHaveAttribute("open", "");
  await expect(pendingDrawer.getByText("暂无额外设备信息。")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(pendingDrawer).toBeHidden();
  await expect(pendingTrigger).toBeFocused();

  await expect(page.getByRole("dialog", { name: "批准设备" })).toHaveCount(0);
  await pending.getByRole("button", { name: "批准" }).click();
  await expect(page.getByRole("dialog", { name: "批准设备" }).locator("details")).toHaveCount(0);
  await page.keyboard.press("Escape");

  const visibleMembers = page.locator(".members-table-wrap:visible, .member-cards:visible");
  const ordinaryMember = visibleMembers.locator("tr, .member-card").filter({ hasText: "Studio Mac" });
  await ordinaryMember.getByRole("button", { name: "Studio Mac", exact: true }).click();

  const drawer = page.getByRole("dialog", { name: "Studio Mac" });
  await expect(drawer.getByText("b1c2d3e4f5")).toBeVisible();
  const details = drawer.locator("details");
  const summary = drawer.locator("summary", { hasText: "诊断信息" });
  await expect(details).not.toHaveAttribute("open", "");
  await summary.focus();
  await page.keyboard.press("Enter");
  await expect(details).toHaveAttribute("open", "");
  await expect(details.locator("dl")).toBeVisible();
  await expect(drawer.getByText("物理 IP")).toBeVisible();
  await expect(drawer.getByText("198.51.100.24")).toBeVisible();
  await expect(drawer.getByText("操作系统")).toHaveCount(0);
  await expect(drawer.getByRole("list", { name: "最近变更" }).getByRole("listitem")).toHaveCount(2);
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();

  const search = page.getByRole("searchbox", { name: "搜索名称、Node ID 或 IP" });
  await search.fill("198.51.100.24");
  await expect(page.getByText("没有符合当前搜索和筛选条件的成员。")).toBeVisible();
  await search.fill("");

  await page.getByRole("button", { name: "Switch to English" }).click();
  const membersEnglish = page.locator(".members-table-wrap:visible, .member-cards:visible");
  const ordinaryEnglish = membersEnglish.locator("tr, .member-card").filter({ hasText: "Studio Mac" });
  await ordinaryEnglish.getByRole("button", { name: "Studio Mac", exact: true }).click();
  const englishDrawer = page.getByRole("dialog", { name: "Studio Mac" });
  await expect(englishDrawer.getByRole("heading", { name: "Connection" })).toBeVisible();
  await expect(englishDrawer.locator("summary", { hasText: "Diagnostics" })).toBeVisible();
  await expect(englishDrawer.locator("details")).not.toHaveAttribute("open", "");
});

test("manages a member from the drawer", async ({ page }) => {
  await signInToNetwork(page);
  const visibleMembers = page.locator(".members-table-wrap:visible, .member-cards:visible");

  await visibleMembers.getByRole("button", { name: "Gateway", exact: true }).click();
  const protectedDrawer = page.getByRole("dialog", { name: "Gateway" });
  await expect(protectedDrawer.getByRole("button", { name: "删除成员" })).toBeDisabled();
  await expect(protectedDrawer.getByRole("button", { name: "取消授权" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(protectedDrawer).toBeHidden();

  await visibleMembers.getByRole("button", { name: "Studio Mac", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: "Studio Mac" });
  await drawer.getByLabel("成员名称").fill("Studio Mini");
  await drawer.getByRole("button", { name: "保存更改" }).click();
  await expect(page.getByText("成员信息已更新。")).toBeVisible();
  const renamed = page.getByRole("dialog", { name: "Studio Mini" });
  await expect(renamed.getByRole("list", { name: "最近变更" }).getByRole("listitem")).toHaveCount(3);
  // Saving disables the focused button; Escape must still reach the drawer.
  await page.keyboard.press("Escape");
  await expect(renamed).toBeHidden();
  await visibleMembers.getByRole("button", { name: "Studio Mini", exact: true }).click();

  await renamed.getByRole("button", { name: "删除成员" }).click();
  await expect(renamed.getByRole("button", { name: "确认操作" })).toBeFocused();
  await renamed.getByRole("button", { name: "确认操作" }).click();
  await expect(renamed).toBeHidden();
  await expect(page.getByText("成员记录已删除。")).toBeVisible();
  await expect(visibleMembers.getByText("Studio Mini")).toHaveCount(0);
});

test("shows the controller role and the correct join command", async ({ page }) => {
  await signInToNetwork(page);
  const visibleMembers = page.locator(".members-table-wrap:visible, .member-cards:visible");
  const controller = visibleMembers.locator("tr, .member-card").filter({ hasText: "deadbeef00" });
  await expect(controller.getByText("主控", { exact: true })).toBeVisible();
  await expect(controller.getByText("在线", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "添加设备" }).click();
  await expect(page.getByText(`zerotier-cli join ${networkId}`)).toBeVisible();
});

test("switches locale and theme without accessibility violations", async ({ page }) => {
  await signInToNetwork(page);
  await expect(page.getByRole("heading", { name: "待审批" })).toBeVisible();
  const lightResults = await new AxeBuilder({ page }).analyze();
  expect(lightResults.violations).toEqual([]);

  await page.getByRole("button", { name: "Switch to English" }).click();
  await expect(page.getByRole("heading", { name: "Member console" })).toBeVisible();

  await page.getByRole("combobox", { name: "Change theme" }).selectOption("dark");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.evaluate(async () => Promise.all(document.getAnimations().map((animation) => animation.finished)));

  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations).toEqual([]);
});

test("member drawer has no accessibility violations in either theme", async ({ page }) => {
  await signInToNetwork(page);
  const visibleMembers = page.locator(".members-table-wrap:visible, .member-cards:visible");
  const settle = () => page.evaluate(async () => Promise.all(document.getAnimations().map((animation) => animation.finished)));

  for (const theme of ["light", "dark"] as const) {
    await page.getByRole("combobox", { name: "切换主题" }).selectOption(theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await visibleMembers.getByRole("button", { name: "Office NAS", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Office NAS" });
    await drawer.locator("summary", { hasText: "诊断信息" }).click();
    await expect(drawer.getByText("该成员还没有变更记录。")).toBeVisible();
    await settle();
    const results = await new AxeBuilder({ page }).include(".sheet-surface").analyze();
    expect(results.violations).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
  }
});

test("restores keyboard focus and honors reduced motion", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await signInToNetwork(page);
  const addDevice = page.getByRole("button", { name: "添加设备" });
  await addDevice.focus();
  await page.keyboard.press("Enter");

  const dialog = page.getByRole("dialog", { name: "添加设备" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "关闭" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(addDevice).toBeFocused();

  const transitionMs = await addDevice.evaluate((element) => {
    const first = getComputedStyle(element).transitionDuration.split(",", 1)[0]!.trim();
    return first.endsWith("ms") ? Number.parseFloat(first) : Number.parseFloat(first) * 1000;
  });
  expect(transitionMs).toBeLessThanOrEqual(0.02);
});

test("uses device cards on compact screens", async ({ page }, testInfo) => {
  test.skip(!testInfo.project.name.includes("mobile"), "mobile layout assertion");
  await signInToNetwork(page);
  await page.setViewportSize({ width: 320, height: 800 });
  await expect(page.locator(".members-table-wrap")).toBeHidden();
  await expect(page.locator(".member-cards")).toBeVisible();
  await expect(page.locator(".member-card")).toHaveCount(3);
  const ordinaryMember = page.locator(".member-cards .member-card").filter({ hasText: "Studio Mac" });
  await ordinaryMember.getByRole("button", { name: "查看详情: Studio Mac" }).click();
  const details = page.getByRole("dialog", { name: "Studio Mac" }).locator("details");
  await details.locator("summary").click();
  await expect(details).toHaveAttribute("open", "");
  await expect(details.locator("dl")).toHaveCSS("grid-template-columns", /^[^ ]+$/u);
  const horizontalOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(horizontalOverflow).toBeLessThanOrEqual(1);
});
