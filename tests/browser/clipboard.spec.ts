import { expect, test } from "@playwright/test";

test("create, unlock, preview, fetch raw, and delete an HTML clip", async ({
  page,
  context,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("./");
  await page.getByLabel("ชื่อคลิป", { exact: true }).fill("โน้ตทดสอบ");
  await page
    .getByLabel("ข้อความที่ต้องการแชร์")
    .fill(
      '<h1>สวัสดีจากคลาวด์</h1><script>window.parent.postMessage("unsafe", "*")</script><img src="x" onerror="alert(1)">',
    );
  await page.locator('input[name="format"][value="html"]').check();
  const responsePromise = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/clips") &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: /สร้างคลิปและลิงก์/ }).click();
  const response = await responsePromise;
  expect(response.status()).toBe(201);
  const clip = await response.json();
  await expect(page.locator("#created-panel")).toBeVisible();
  const shareUrl = await page.locator("#share-url").inputValue();
  const pin = await page.locator("#created-pin").textContent();
  expect(pin).toMatch(/^\d{8}$/);

  const recipient = await context.newPage();
  recipient.on("pageerror", (error) => errors.push(error.message));
  await recipient.goto(shareUrl);
  await recipient
    .getByLabel("PIN 8 หลัก")
    .fill(pin === "00000000" ? "99999999" : "00000000");
  await recipient.locator("#unlock-button").click();
  await expect(recipient.getByRole("alert")).toContainText("PIN ไม่ถูกต้อง");
  await recipient.getByLabel("PIN 8 หลัก").fill(pin!);
  await recipient.locator("#unlock-button").click();
  await expect(recipient.locator("#reader-source")).toContainText(
    "สวัสดีจากคลาวด์",
  );
  await recipient.getByRole("button", { name: "Preview", exact: true }).click();
  await expect(
    recipient
      .frameLocator("#reader-preview")
      .getByRole("heading", { name: "สวัสดีจากคลาวด์" }),
  ).toBeVisible();
  expect(
    await recipient
      .frameLocator("#reader-preview")
      .locator("script, [onerror]")
      .count(),
  ).toBe(0);

  const raw = await context.request.get(clip.rawUrl);
  expect(raw.status()).toBe(200);
  expect(raw.headers()["content-type"]).toContain("text/plain");
  expect(await raw.text()).toContain("<h1>");
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "ลบคลิป โน้ตทดสอบ" }).click();
  await expect(page.locator("#recent-clips")).not.toContainText("โน้ตทดสอบ");
  const revoked = await context.request.get(clip.rawUrl);
  expect(revoked.status()).toBe(404);
  expect(errors).toEqual([]);
});

test("imports a Markdown file, renders it, and works on a narrow screen", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("./");
  await page.locator("#file-input").setInputFiles({
    name: "รายการงาน.md",
    mimeType: "text/markdown",
    buffer: Buffer.from("# แผนวันนี้\n\n- ทดสอบระบบ\n- ส่งต่อข้อความ"),
  });
  await expect(page.getByLabel("ชื่อคลิป", { exact: true })).toHaveValue(
    "รายการงาน",
  );
  await expect(page.locator('input[name="format"][value="md"]')).toBeChecked();
  const created = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/clips") &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: /สร้างคลิปและลิงก์/ }).click();
  const clip = await (await created).json();
  const share = await page.locator("#share-url").inputValue();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  const reader = await context.newPage();
  await reader.goto(share);
  await reader.getByLabel("PIN 8 หลัก").fill(clip.pin);
  await reader.locator("#unlock-button").click();
  await reader.getByRole("button", { name: "Preview", exact: true }).click();
  await expect(
    reader
      .frameLocator("#reader-preview")
      .getByRole("heading", { name: "แผนวันนี้" }),
  ).toBeVisible();
  const deleted = await context.request.delete(
    `${new URL(clip.rawUrl).origin}/api/clips/${clip.id}`,
    {
      headers: { Authorization: `Bearer ${clip.deleteToken}` },
    },
  );
  expect(deleted.status()).toBe(204);
});
