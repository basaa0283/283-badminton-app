import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { permissions, UserRole } from "@/lib/permissions";
import { getCurrentTenantId } from "@/lib/tenant";

// GET /api/admin/alerts - 管理者ホームに出すアラート用集計
// 軽量に keep。今は承認待ち件数のみ。
export async function GET() {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user) {
      return NextResponse.json(
        { success: false, error: { code: "UNAUTHORIZED" } },
        { status: 401 }
      );
    }
    const role = session.user.role as UserRole;
    if (!permissions.canAccessAdmin(role)) {
      return NextResponse.json(
        { success: false, error: { code: "FORBIDDEN" } },
        { status: 403 }
      );
    }

    // 保留中 (holdAt != null) は別バケツでカウントし、TOP バナーには出さない。
    // 承認待ちは「このテナントでの Membership.role が pending」の人
    const tenantId = await getCurrentTenantId();
    const pendingInTenant = { memberships: { some: { tenantId, role: "pending" } } };
    const [pendingCount, heldCount] = await Promise.all([
      prisma.user.count({ where: { ...pendingInTenant, holdAt: null } }),
      prisma.user.count({ where: { ...pendingInTenant, holdAt: { not: null } } }),
    ]);

    return NextResponse.json({
      success: true,
      data: { pendingCount, heldCount },
    });
  } catch (error) {
    console.error("GET /api/admin/alerts error:", error);
    return NextResponse.json(
      { success: false, error: { code: "INTERNAL_ERROR", message: "サーバーエラーが発生しました" } },
      { status: 500 }
    );
  }
}
