import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { mergeProvisionalUser } from "@/lib/user-merge";
import { getDefaultTenantId } from "@/lib/tenant";

// POST /api/invite/complete - LINEログイン後に仮アカウントとマージ
export async function POST(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user) {
      return NextResponse.json({ success: false, error: { code: "UNAUTHORIZED" } }, { status: 401 });
    }

    const body = await request.json().catch(() => null);
    const token = typeof body?.token === "string" ? body.token : "";
    if (!token) {
      return NextResponse.json({ success: false, error: { code: "VALIDATION_ERROR" } }, { status: 400 });
    }

    const invitation = await prisma.invitationToken.findUnique({
      where: { token },
      include: { user: { select: { id: true, lineId: true } } },
    });

    if (!invitation) {
      return NextResponse.json(
        { success: false, error: { code: "NOT_FOUND", message: "招待リンクが見つかりません" } },
        { status: 404 }
      );
    }

    if (invitation.expiresAt < new Date()) {
      return NextResponse.json(
        { success: false, error: { code: "EXPIRED", message: "招待リンクの有効期限が切れています" } },
        { status: 410 }
      );
    }

    const provisionalUser = invitation.user;
    const currentUserId = session.user.id;

    // 自分自身への招待は無効
    if (provisionalUser.id === currentUserId) {
      return NextResponse.json(
        { success: false, error: { code: "INVALID", message: "無効な招待です" } },
        { status: 400 }
      );
    }

    // 引き継げるのは LINE 未連携の仮アカウントだけ (実ユーザーの権限・出欠の乗っ取り防止)
    const provisionalAccounts = await prisma.account.count({
      where: { userId: provisionalUser.id },
    });
    if (provisionalUser.lineId || provisionalAccounts > 0) {
      return NextResponse.json(
        { success: false, error: { code: "INVALID", message: "無効な招待です" } },
        { status: 400 }
      );
    }

    // 招待を発行したテナントの所属として引き継ぐ
    const tenantId = invitation.tenantId ?? (await getDefaultTenantId());
    const provisionalMembership = await prisma.membership.findUnique({
      where: { userId_tenantId: { userId: provisionalUser.id, tenantId } },
    });
    if (!provisionalMembership) {
      return NextResponse.json(
        { success: false, error: { code: "INVALID", message: "無効な招待です" } },
        { status: 400 }
      );
    }

    await mergeProvisionalUser({
      provisionalUserId: provisionalUser.id,
      keepUserId: currentUserId,
      tenantId,
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("POST /api/invite/complete error:", error);
    return NextResponse.json({ success: false, error: { code: "INTERNAL_ERROR", message: "サーバーエラーが発生しました" } }, { status: 500 });
  }
}
