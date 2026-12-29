import { test, expect } from "@playwright/test";
import { adminUserId, loginAs } from "./helpers/auth";

/**
 * テナント (サークル) 間の分離のリグレッションテスト。
 *
 * 2026-12 のセキュリティレビューで、他テナントの管理者が 28ばど のメンバーを
 * 閲覧・改ざん・削除できる / 28ばど の admin を作れる問題が見つかった。
 * - 他テナントの URL からは、28ばど のメンバーの一覧・詳細・更新・削除ができないこと
 * - 28ばど に所属していないユーザーは、28ばど では pending 扱いになること
 *
 * テナントの作成に platform admin 権限が必要なため、E2E 管理者が
 * platform admin でない環境ではスキップする。作成したテナントは slug が
 * "e2e-" で始まり、パイプラインの cleanup ジョブが回収する。
 */
test.describe("テナント間の分離", () => {
  test("他テナントから 28ばど のメンバーを操作できず、未所属なら pending になる", async ({ page, browserName }) => {
    const admin = adminUserId();
    test.skip(!admin, "E2E_ADMIN_USER_ID 未設定のためスキップ");
    test.skip(browserName === "webkit", "WebKit のセッション切替不安定のためスキップ");

    let member28Id: string | undefined;
    let otherTenantUserId: string | undefined;
    const otherSlug = `e2e-${Date.now().toString(36)}`;

    try {
      await loginAs(page, admin!);
      const session = await (await page.request.get("/api/auth/session")).json();
      test.skip(!session.user?.isPlatformAdmin, "E2E 管理者が platform admin でないためスキップ");

      // 28ばど のメンバー (仮アカウント) を作る
      const m28 = await page.request.post("/api/admin/members", {
        data: { nickname: `E2E_iso_28_${Date.now()}` },
      });
      expect(m28.status(), await m28.text()).toBe(201);
      member28Id = (await m28.json()).data.id as string;

      // 別テナントを作り、その URL を開く (以降の API はそのテナントで動く)
      const t = await page.request.post("/api/platform/tenants", {
        data: { name: `E2E isolation ${otherSlug}`, slug: otherSlug, plan: "complimentary" },
      });
      expect(t.status(), await t.text()).toBe(201);
      await page.goto(`/${otherSlug}`);

      // 他テナントからは 28ばど のメンバーが見えない・操作できない
      const list = await (await page.request.get("/api/members")).json();
      expect(list.data.map((u: { id: string }) => u.id)).not.toContain(member28Id);
      expect((await page.request.get(`/api/members/${member28Id}`)).status()).toBe(404);
      expect(
        (await page.request.put(`/api/members/${member28Id}`, { data: { role: "admin" } })).status(),
      ).toBe(404);
      expect((await page.request.delete(`/api/admin/members/${member28Id}`)).status()).toBe(404);

      // 他テナントのユーザーを作り admin にする (このテナントでの admin)
      const o = await page.request.post("/api/admin/members", {
        data: { nickname: `E2E_iso_other_${Date.now()}` },
      });
      otherTenantUserId = (await o.json()).data.id as string;
      const promote = await page.request.put(`/api/members/${otherTenantUserId}`, {
        data: { role: "admin" },
      });
      expect(promote.ok(), await promote.text()).toBeTruthy();

      // そのユーザーで 28ばど を開くと、所属が無いので pending になる (admin にならない)
      await page.context().clearCookies();
      const csrf = (await (await page.request.get("/api/auth/csrf")).json()).csrfToken as string;
      await page.request.post("/api/auth/callback/dev-login", {
        form: { csrfToken: csrf, userId: otherTenantUserId, callbackUrl: "/", json: "true" },
      });
      const baseURL = new URL(page.url() === "about:blank" ? "http://localhost" : page.url());
      await page.context().addCookies([
        { name: "tenant-slug", value: "28bad", domain: baseURL.hostname, path: "/" },
      ]);
      const s28 = await (await page.request.get("/api/auth/session")).json();
      expect(s28.user.role).toBe("pending");
    } finally {
      await page.context().clearCookies();
      await loginAs(page, admin!);
      if (member28Id) await page.request.delete(`/api/admin/members/${member28Id}`).catch(() => {});
      if (otherTenantUserId) {
        // 他テナント所属のユーザーは、そのテナントの URL から削除する
        await page.goto(`/${otherSlug}`).catch(() => {});
        await page.request.delete(`/api/admin/members/${otherTenantUserId}`).catch(() => {});
      }
    }
  });
});
