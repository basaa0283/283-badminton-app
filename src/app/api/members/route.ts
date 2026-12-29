import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { permissions, UserRole } from "@/lib/permissions";
import { computeAge } from "@/lib/age";
import { getCurrentTenantId, tenantMemberWhere } from "@/lib/tenant";

// GET /api/members - メンバー一覧取得（管理者権限のみ）
export async function GET() {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user) {
      return NextResponse.json(
        { success: false, error: { code: "UNAUTHORIZED", message: "ログインが必要です" } },
        { status: 401 }
      );
    }

    const role = session.user.role as UserRole;

    // 管理者権限チェック
    if (!permissions.canAccessAdmin(role)) {
      return NextResponse.json(
        { success: false, error: { code: "FORBIDDEN", message: "権限がありません" } },
        { status: 403 }
      );
    }

    // このテナントに所属するユーザーだけ。role はテナントごとの Membership から出す
    const tenantId = await getCurrentTenantId();
    const users = await prisma.user.findMany({
      where: tenantMemberWhere(tenantId),
      orderBy: { lastActiveAt: { sort: "desc", nulls: "last" } },
      select: {
        id: true,
        nickname: true,
        profileImageUrl: true,
        role: true,
        gender: true,
        birthdate: true,
        ageVisible: true,
        comment: true,
        lastActiveAt: true,
        skillLevel: true,
        createdAt: true,
        holdAt: true,
        holdMessageSentAt: true,
        memberships: { where: { tenantId }, select: { role: true } },
      },
    });

    // admin 限定エンドポイントなので、ageVisible に関わらず管理者には全情報を返す。
    const members = users.map((user) => ({
      id: user.id,
      nickname: user.nickname,
      profileImageUrl: user.profileImageUrl,
      role: user.memberships[0]?.role ?? "pending",
      gender: user.gender,
      birthdate: user.birthdate,
      age: computeAge(user.birthdate),
      ageVisible: user.ageVisible,
      comment: user.comment,
      lastActiveAt: user.lastActiveAt,
      skillLevel: user.skillLevel,
      createdAt: user.createdAt,
      holdAt: user.holdAt,
      holdMessageSentAt: user.holdMessageSentAt,
    }));

    return NextResponse.json({ success: true, data: members });
  } catch (error) {
    console.error("Members GET error:", error);
    return NextResponse.json(
      { success: false, error: { code: "INTERNAL_ERROR", message: "サーバーエラーが発生しました" } },
      { status: 500 }
    );
  }
}
