import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { permissions, UserRole, roleRank } from "@/lib/permissions";
import { logActivity } from "@/lib/activity-log";
import { removeUserFromTenant } from "@/lib/user-delete";
import { getCurrentTenantMembership } from "@/lib/tenant";

// DELETE /api/admin/members/[userId] - メンバー削除
export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ userId: string }> }
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user) {
      return NextResponse.json({ success: false, error: { code: "UNAUTHORIZED" } }, { status: 401 });
    }

    const role = session.user.role as UserRole;
    if (!permissions.canAccessAdmin(role)) {
      return NextResponse.json({ success: false, error: { code: "FORBIDDEN" } }, { status: 403 });
    }

    const { userId } = await params;

    if (userId === session.user.id) {
      return NextResponse.json(
        { success: false, error: { code: "FORBIDDEN", message: "自分自身は削除できません" } },
        { status: 403 }
      );
    }

    const target = await prisma.user.findUnique({ where: { id: userId } });
    // 他テナントのユーザーは削除できない (存在しない扱い)
    const { tenantId, membership } = await getCurrentTenantMembership(userId);
    if (!target || !membership) {
      return NextResponse.json({ success: false, error: { code: "NOT_FOUND" } }, { status: 404 });
    }
    // プラットフォーム管理者は削除不可。自分と同等以上の権限のメンバーは admin 以外は削除不可
    if (
      target.isPlatformAdmin ||
      (role !== "admin" && roleRank(membership.role) >= roleRank(role))
    ) {
      return NextResponse.json(
        { success: false, error: { code: "FORBIDDEN", message: "このメンバーを削除する権限がありません" } },
        { status: 403 }
      );
    }

    const removed = await removeUserFromTenant(userId, tenantId);

    void logActivity({
      userId: session.user.id,
      action: membership.role === "pending" ? "member.reject" : "member.delete",
      entityType: "User",
      entityId: userId,
      metadata: { targetNickname: target.nickname, previousRole: membership.role, removed },
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("DELETE /api/admin/members error:", error);
    return NextResponse.json(
      { success: false, error: { code: "INTERNAL_ERROR", message: "サーバーエラーが発生しました" } },
      { status: 500 }
    );
  }
}
