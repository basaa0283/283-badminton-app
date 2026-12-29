import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { permissions, UserRole, getRoleName, roleRank } from "@/lib/permissions";
import { computeAge } from "@/lib/age";
import { adminUpdateMemberSchema } from "@/lib/validations";
import { notifyApprovalGranted } from "@/lib/line-messaging";
import { logActivity } from "@/lib/activity-log";
import { getCurrentTenantMembership } from "@/lib/tenant";

interface Params {
  params: Promise<{ userId: string }>;
}

// GET /api/members/[userId] - メンバー詳細取得
export async function GET(request: NextRequest, { params }: Params) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user) {
      return NextResponse.json(
        { success: false, error: { code: "UNAUTHORIZED", message: "ログインが必要です" } },
        { status: 401 }
      );
    }

    const role = session.user.role as UserRole;
    if (!permissions.canViewMemberDetails(role)) {
      return NextResponse.json(
        { success: false, error: { code: "FORBIDDEN", message: "メンバー詳細の閲覧権限がありません" } },
        { status: 403 }
      );
    }

    const { userId } = await params;
    const isAdmin = permissions.canAccessAdmin(role);

    // 他テナントのユーザーは存在しない扱いにする (本名・管理者メモ等の漏洩防止)
    const { tenantId, membership } = await getCurrentTenantMembership(userId);
    if (!membership) {
      return NextResponse.json(
        { success: false, error: { code: "NOT_FOUND", message: "メンバーが見つかりません" } },
        { status: 404 }
      );
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        nickname: true,
        firstName: true,
        lastName: true,
        profileImageUrl: true,
        role: true,
        gender: true,
        birthdate: true,
        ageVisible: true,
        comment: true,
        lastActiveAt: true,
        skillLevel: true,
        adminNote: true,
        priorityScore: true,
        lifetimePoints: true,
        availablePoints: true,
        createdAt: true,
        _count: {
          select: {
            attendances: {
              where: { status: "attending", tenantId },
            },
          },
        },
      },
    });

    if (!user) {
      return NextResponse.json(
        { success: false, error: { code: "NOT_FOUND", message: "メンバーが見つかりません" } },
        { status: 404 }
      );
    }

    // 過去のイベント参加回数を取得（終了したイベントのみ）
    const pastAttendanceCount = await prisma.attendance.count({
      where: {
        userId: userId,
        status: "attending",
        tenantId,
        event: {
          eventDate: { lt: new Date() },
        },
      },
    });

    // 管理者には全フィールド、一般ユーザーには制限されたフィールドを返す
    const responseData: Record<string, unknown> = {
      id: user.id,
      nickname: user.nickname,
      profileImageUrl: user.profileImageUrl,
      role: membership.role,
      gender: user.gender,
      birthdate: user.ageVisible ? user.birthdate : null,
      age: user.ageVisible ? computeAge(user.birthdate) : null,
      ageVisible: user.ageVisible,
      comment: user.comment,
      lastActiveAt: user.lastActiveAt,
      createdAt: user.createdAt,
      attendanceCount: user._count.attendances,
      pastAttendanceCount,
    };

    // 自分自身の閲覧はログから除外 (回遊ノイズになる)
    if (session.user.id !== userId) {
      void logActivity({
        userId: session.user.id,
        action: "member.view",
        entityType: "User",
        entityId: userId,
        metadata: { targetNickname: user.nickname },
      });
    }

    // 管理者権限の場合、追加の管理者専用フィールドを含める
    if (isAdmin) {
      responseData.firstName = user.firstName;
      responseData.lastName = user.lastName;
      responseData.skillLevel = user.skillLevel;
      responseData.adminNote = user.adminNote;
      responseData.priorityScore = user.priorityScore;
      responseData.lifetimePoints = user.lifetimePoints;
      responseData.availablePoints = user.availablePoints;
      // 管理者には生年月日・年齢を常に表示
      responseData.birthdate = user.birthdate;
      responseData.age = computeAge(user.birthdate);

      // 直近の PointTransaction 10 件 (動作確認用)
      const recentTransactions = await prisma.pointTransaction.findMany({
        where: { userId },
        orderBy: { createdAt: "desc" },
        take: 10,
        select: {
          id: true,
          delta: true,
          reason: true,
          entityType: true,
          entityId: true,
          createdAt: true,
        },
      });
      responseData.pointTransactions = recentTransactions;
    }

    return NextResponse.json({
      success: true,
      data: responseData,
    });
  } catch (error) {
    console.error("Member GET error:", error);
    return NextResponse.json(
      { success: false, error: { code: "INTERNAL_ERROR", message: "サーバーエラーが発生しました" } },
      { status: 500 }
    );
  }
}

// PUT /api/members/[userId] - メンバー情報更新（管理者用）
export async function PUT(request: NextRequest, { params }: Params) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user) {
      return NextResponse.json(
        { success: false, error: { code: "UNAUTHORIZED", message: "ログインが必要です" } },
        { status: 401 }
      );
    }

    const role = session.user.role as UserRole;
    if (!permissions.canAccessAdmin(role)) {
      return NextResponse.json(
        { success: false, error: { code: "FORBIDDEN", message: "メンバー編集の権限がありません" } },
        { status: 403 }
      );
    }

    const { userId } = await params;
    const body = await request.json();
    const parsed = adminUpdateMemberSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        {
          success: false,
          error: {
            code: "VALIDATION_ERROR",
            message: parsed.error.issues[0]?.message || "入力内容に誤りがあります",
          },
        },
        { status: 400 }
      );
    }

    const existing = await prisma.user.findUnique({ where: { id: userId } });
    // 他テナントのユーザーは編集できない (存在しない扱い)
    const { tenantId, membership } = await getCurrentTenantMembership(userId);
    if (!existing || !membership) {
      return NextResponse.json(
        { success: false, error: { code: "NOT_FOUND", message: "メンバーが見つかりません" } },
        { status: 404 }
      );
    }
    const previousRole = membership.role;

    // 自分自身の権限は変更できない（実際に変更があった場合のみブロック）
    if (
      parsed.data.role &&
      parsed.data.role !== previousRole &&
      userId === session.user.id
    ) {
      return NextResponse.json(
        { success: false, error: { code: "FORBIDDEN", message: "自分自身の権限は変更できません" } },
        { status: 403 }
      );
    }

    // 自分と同等以上の権限を持つメンバーは、admin 以外は編集できない
    // (subadmin が admin を降格・改ざんするのを防ぐ)
    if (userId !== session.user.id && role !== "admin" && roleRank(previousRole) >= roleRank(role)) {
      return NextResponse.json(
        { success: false, error: { code: "FORBIDDEN", message: "このメンバーを編集する権限がありません" } },
        { status: 403 }
      );
    }

    // admin権限への変更は admin のみ可能
    if (parsed.data.role === "admin" && previousRole !== "admin" && role !== "admin") {
      return NextResponse.json(
        { success: false, error: { code: "FORBIDDEN", message: "管理者権限の付与は管理者のみ可能です" } },
        { status: 403 }
      );
    }

    // 更新データを構築 (プロフィールは現状 User 共通。role はテナントごとの Membership にだけ書く)
    const updateData: Record<string, unknown> = {};
    if (parsed.data.nickname !== undefined) updateData.nickname = parsed.data.nickname;
    if (parsed.data.firstName !== undefined) updateData.firstName = parsed.data.firstName;
    if (parsed.data.lastName !== undefined) updateData.lastName = parsed.data.lastName;
    if (parsed.data.gender !== undefined) updateData.gender = parsed.data.gender;
    if (parsed.data.birthdate !== undefined) {
      updateData.birthdate = parsed.data.birthdate ? new Date(parsed.data.birthdate) : null;
    }
    if (parsed.data.ageVisible !== undefined) updateData.ageVisible = parsed.data.ageVisible;
    if (parsed.data.comment !== undefined) updateData.comment = parsed.data.comment;
    if (parsed.data.skillLevel !== undefined) updateData.skillLevel = parsed.data.skillLevel;
    if (parsed.data.adminNote !== undefined) updateData.adminNote = parsed.data.adminNote;
    if (parsed.data.priorityScore !== undefined) updateData.priorityScore = parsed.data.priorityScore;

    const [user, updatedMembership] = await prisma.$transaction([
      prisma.user.update({
        where: { id: userId },
        data: updateData,
        select: {
          id: true,
          nickname: true,
          firstName: true,
          lastName: true,
          profileImageUrl: true,
          gender: true,
          birthdate: true,
          ageVisible: true,
          comment: true,
          skillLevel: true,
          adminNote: true,
          priorityScore: true,
          lineId: true,
        },
      }),
      prisma.membership.update({
        where: { userId_tenantId: { userId, tenantId } },
        data: parsed.data.role !== undefined ? { role: parsed.data.role } : {},
        select: { role: true },
      }),
    ]);
    const newRole = updatedMembership.role;

    // 承認 (pending → 他ロール) の場合、対象ユーザーに LINE で通知。
    // 失敗しても保存自体は成功させる (fire-and-forget)。
    if (previousRole === "pending" && newRole !== "pending" && user.lineId) {
      const appUrl =
        process.env.NEXTAUTH_URL ||
        "https://prod-283-badminton-app-gsacfjcnezadeugd.japanwest-01.azurewebsites.net";
      void notifyApprovalGranted({
        lineId: user.lineId,
        nickname: user.nickname,
        roleLabel: getRoleName(newRole as UserRole),
        appUrl,
      }).catch((err) => console.error("[member.PUT] notifyApprovalGranted failed:", err));
    }

    void logActivity({
      userId: session.user.id,
      action:
        previousRole === "pending" && newRole !== "pending"
          ? "member.approve"
          : previousRole !== newRole
            ? "member.role_change"
            : "member.update",
      entityType: "User",
      entityId: user.id,
      metadata: {
        targetNickname: user.nickname,
        previousRole,
        newRole,
      },
    });

    // lineId はクライアントには返さない
    const { lineId: _lineId, ...userPublic } = user;
    void _lineId;
    return NextResponse.json({
      success: true,
      data: { ...userPublic, role: newRole, age: computeAge(user.birthdate) },
    });
  } catch (error) {
    console.error("Member PUT error:", error);
    return NextResponse.json(
      { success: false, error: { code: "INTERNAL_ERROR", message: "サーバーエラーが発生しました" } },
      { status: 500 }
    );
  }
}
