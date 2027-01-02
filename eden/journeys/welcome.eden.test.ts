import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as v from "valibot";
import { test } from "vite-plus/test";
import { openPage, withPage } from "./browser.ts";
import { api, aurralRows } from "./eden.ts";

test("someone added after setup picks artists once, then lands on the page they opened", async () => {
  const login = { username: `new-${randomUUID().slice(0, 8)}`, password: randomUUID() };
  const { id } = v.parse(v.object({ id: v.number() }), await api.post("/users", login));
  const favorites = () =>
    aurralRows("SELECT entity_kind FROM subsonic_stars WHERE user_id = ?", id).length;
  try {
    await withPage(async (_, browser) => {
      const first = await openPage(browser, { login, route: "/library/albums?view=mine" });
      await first.getByRole("heading", { name: "Pick artists you love" }).waitFor();
      assert.equal(await first.getByText(/^Step \d/).count(), 0);
      assert.equal(favorites(), 0);
      await first.locator(".welcome-artist").first().click();
      await first.getByRole("button", { name: "Continue" }).click();
      await first.waitForURL("**/library/albums?view=mine");
      assert.equal(favorites(), 1);

      const second = await openPage(browser, { login });
      await second.getByRole("textbox", { name: /Search music/ }).waitFor();
      assert.equal(new URL(second.url()).pathname, "/");
    });
  } finally {
    await api.request("DELETE", `/users/${id}`);
  }
});
