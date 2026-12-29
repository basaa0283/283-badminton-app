import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { permissions, UserRole } from "@/lib/permissions";
import { z } from "zod";
import { logActivity } from "@/lib/activity-log";
import { getCurrentTenantId } from "@/lib/tenant";
import { mergeProvisionalUser } from "@/lib/user-merge";

const mergeSchema = z.object({
  provisionalUserId: z.string().min(1),
});

interface Params {
  params: Promise<{ userId: string }>;
}

// PUT /api/admin/members/[userId]/merge
// 承認画面で「既存の仮アカウントとマージ」を実行する。
//   - URL の userId: ゲスト動線で来た pending ユーザー (LINE 連携済み、これを残す)
//   - body.provisionalUserId: 管理者が事前に作成していた visitor 仮アカウント
//                              (この行は削除し、プロフィール / 出欠 / role を pending 側に移す)
//
// /api/invite/complete とほぼ同じ移行ロジック。
export async function PUT(request: NextRequest, { params }: Params) {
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

    const { userId } = await params;
    const body = await request.json();
    const parsed = mergeSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.issues[0]?.message } },
        { status: 400 }
      );
    }
    const provisionalUserId = parsed.data.provisionalUserId;

    if (userId === provisionalUserId) {
      return NextResponse.json(
        { success: false, error: { code: "VALIDATION_ERROR", message: "同じユーザーをマージ対象にはできません" } },
        { status: 400 }
      );
    }

    const pendingUser = await prisma.user.findUnique({ where: { id: userId } });
    const provisionalUser = await prisma.user.findUnique({
      where: { id: provisionalUserId },
    });

    if (!pendingUser || !provisionalUser) {
      return NextResponse.json(
        { success: false, error: { code: "NOT_FOUND" } },
        { status: 404 }
      );
    }

    // 安全弁: 仮アカウント側に lineId が紐づいている (= 実ユーザー連携済み) なら拒否
    if (provisionalUser.lineId) {
      return NextResponse.json(
        {
          success: false,
          error: {
            code: "PROVISIONAL_HAS_LINE",
            message: "マージ対象の仮アカウントが既に LINE 連携されています。手動で再確認してください。",
          },
        },
        { status: 400 }
      );
    }

    // 両者がこのテナントに所属していることを確認 (他テナントのユーザーは操作させない)
    const tenantId = await getCurrentTenantId();
    const [pendingMembership, provisionalMembership] = await Promise.all([
      prisma.membership.findUnique({ where: { userId_tenantId: { userId, tenantId } } }),
      prisma.membership.findUnique({
        where: { userId_tenantId: { userId: provisionalUserId, tenantId } },
      }),
    ]);
    if (!pendingMembership || !provisionalMembership) {
      return NextResponse.json(
        { success: false, error: { code: "NOT_FOUND" } },
        { status: 404 }
      );
    }

    const mergedRole = await mergeProvisionalUser({
      provisionalUserId,
      keepUserId: userId,
      tenantId,
    });

    void logActivity({
      userId: session.user.id,
      action: "member.merge",
      entityType: "User",
      entityId: userId,
      metadata: {
        keptUserId: userId,
        mergedFromUserId: provisionalUserId,
        mergedRole,
      },
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("PUT /api/admin/members/[userId]/merge error:", error);
    return NextResponse.json(
      { success: false, error: { code: "INTERNAL_ERROR", message: "サーバーエラーが発生しました" } },
      { status: 500 }
    );
  }
}
