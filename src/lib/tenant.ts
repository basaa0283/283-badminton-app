import { prisma } from "./prisma";

// マルチテナント P1: 移行期間中のデフォルトテナント解決。
// URL からの slug 解決 (P2) までは、全データを 28bad テナントとして扱う。
// 設計: docs/superpowers/specs/2026-09-04-multi-tenant-business-design.md

export const DEFAULT_TENANT_SLUG = "28bad";
const DEFAULT_TENANT_NAME = "２８ばど";

// プロセス内キャッシュ。テナント ID は不変なので TTL 無しで持つ。
let cachedDefaultTenantId: string | null = null;

// デフォルトテナント (28bad) の ID を返す。
// 存在しない環境 (新規ローカル DB / e2e など) では自動作成する (冪等)。
export async function getDefaultTenantId(): Promise<string> {
  if (cachedDefaultTenantId) return cachedDefaultTenantId;
  const tenant = await prisma.tenant.upsert({
    where: { slug: DEFAULT_TENANT_SLUG },
    update: {},
    create: {
      slug: DEFAULT_TENANT_SLUG,
      name: DEFAULT_TENANT_NAME,
      status: "active",
      plan: "complimentary",
    },
  });
  cachedDefaultTenantId = tenant.id;
  return tenant.id;
}

// 未知 slug 用の番兵 ID。どのレコードの tenantId とも一致しない
export const NONEXISTENT_TENANT_ID = "tenant-not-found";

// slug → tenantId のプロセス内キャッシュ (不変扱い)
const slugIdCache = new Map<string, string>();

// リクエストの cookie (middleware がセットした tenant-slug) を読む。
// cron やスクリプト等リクエスト外のコンテキストでは null を返す。
async function getRequestTenantSlug(): Promise<string | null> {
  try {
    const { cookies } = await import("next/headers");
    const store = await cookies();
    return store.get("tenant-slug")?.value ?? null;
  } catch {
    return null;
  }
}

// 現在のリクエストが属するテナント ID。
// P2: middleware が URL の slug を cookie に載せるので、それを解決する。
// cookie が無い/不正な場合はデフォルトテナント (28bad) にフォールバック。
// 呼び出し側はこの関数だけ使うこと。
export async function getCurrentTenantId(): Promise<string> {
  const slug = await getRequestTenantSlug();
  if (!slug || slug === DEFAULT_TENANT_SLUG) return getDefaultTenantId();

  const cached = slugIdCache.get(slug);
  if (cached) return cached;
  const tenant = await prisma.tenant.findUnique({
    where: { slug },
    select: { id: true },
  });
  // 未知 slug (タイプミス・未承認) はデフォルトに倒さない。28ばど のデータが
  // 別 URL で見えてしまうのを防ぐため、存在しない ID を返して何もヒットさせない。
  if (!tenant) return NONEXISTENT_TENANT_ID;
  slugIdCache.set(slug, tenant.id);
  return tenant.id;
}

// 読み取りクエリ用の tenant フィルタ断片。where に AND で合成して使う。
// v4.0.0 で DEV/PROD とも tenantId の backfill が完了したため、
// NULL 許容 (移行期間の安全弁) は撤去済み。全レコードが tenantId を持つ前提。
export async function tenantWhere(): Promise<{ tenantId: string }> {
  const tenantId = await getCurrentTenantId();
  return { tenantId };
}

// User を「指定テナントに所属するユーザー」に絞る where 断片。
// User テーブルは全テナント共通なので、User を読む・選ぶクエリには必ず合成すること。
export function tenantMemberWhere(tenantId: string): {
  memberships: { some: { tenantId: string } };
} {
  return { memberships: { some: { tenantId } } };
}

// 指定ユーザーの、現在テナントでの所属情報。所属していなければ null。
// 他テナントのユーザーを操作させないため、メンバーを読み書きする API の
// 冒頭で必ず確認する。
export async function getCurrentTenantMembership(userId: string) {
  const tenantId = await getCurrentTenantId();
  const membership = await prisma.membership.findUnique({
    where: { userId_tenantId: { userId, tenantId } },
  });
  return { tenantId, membership };
}

// 現在のリクエストがデフォルトテナント (28bad) のものか。
export async function isDefaultTenantRequest(): Promise<boolean> {
  return (await getCurrentTenantId()) === (await getDefaultTenantId());
}

// SystemSetting (主キーが key のまま)・MemberTag・Tournament はまだ全テナント共通なので、
// 他テナントの管理者に 28ばど の設定・タグ・大会を書き換えさせないよう、書き込みを
// デフォルトテナントのリクエストか platform admin に限る。テナント別化までの暫定措置。
export async function canWriteSharedData(user: { isPlatformAdmin?: boolean }): Promise<boolean> {
  if (user.isPlatformAdmin) return true;
  return isDefaultTenantRequest();
}

// 現在のリクエストのテナント情報 (メールの件名・リンク URL 生成用)。
// メール内リンクは必ず slug 付き URL にすること (slug 無し URL はデフォルト
// テナントへリダイレクトされるため、他テナントのユーザーには 404 になる)。
export async function getCurrentTenantInfo(): Promise<{
  id: string;
  slug: string;
  name: string;
}> {
  const tenantId = await getCurrentTenantId();
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { id: true, slug: true, name: true },
  });
  // getCurrentTenantId が返す ID は必ず存在するが、型上の保険としてフォールバック
  return tenant ?? { id: tenantId, slug: DEFAULT_TENANT_SLUG, name: DEFAULT_TENANT_NAME };
}

// テスト用: キャッシュをリセットする
export function _resetTenantCacheForTest(): void {
  cachedDefaultTenantId = null;
}
