import { prisma } from "./prisma";

// 仮アカウント (管理者が作った LINE 未連携のユーザー) を、実ユーザーにまとめる。
// 管理画面のマージと、招待リンクからの引き継ぎの両方で使う。
// - 出欠・出欠履歴・大会成績などを keepUserId 側へ付け替える
// - 仮アカウントの tenantId での所属 (role / プロフィール) を keepUserId の Membership に反映する
// - 仮アカウントは削除する
// 呼び出し側で「仮アカウントが LINE 未連携であること」「両者が tenantId に所属していること」
// を確認してから呼ぶこと。戻り値は引き継いだ role。
export async function mergeProvisionalUser({
  provisionalUserId,
  keepUserId,
  tenantId,
}: {
  provisionalUserId: string;
  keepUserId: string;
  tenantId: string;
}): Promise<string> {
  const userId = keepUserId;
  const pendingUser = await prisma.user.findUniqueOrThrow({ where: { id: keepUserId } });
  const provisionalUser = await prisma.user.findUniqueOrThrow({
    where: { id: provisionalUserId },
    include: { attendances: true, attendanceHistories: true },
  });

  // セッションの role は Membership から解決されるため、仮アカウントの所属情報
  // (テナント内の role / プロフィール) を pending 側の Membership に引き継ぐ。
  const provisionalMembership = await prisma.membership.findUnique({
    where: { userId_tenantId: { userId: provisionalUserId, tenantId } },
  });
  const mergedRole = provisionalMembership?.role ?? provisionalUser.role;
  const mergedNickname =
    provisionalMembership?.nickname ??
    (provisionalUser.nickname !== "名無し" ? provisionalUser.nickname : pendingUser.nickname);
  const provisionalTags = await prisma.userMemberTag.findMany({
    where: { userId: provisionalUserId },
    select: { tagId: true },
  });
  const pendingTagIds = new Set(
    (
      await prisma.userMemberTag.findMany({
        where: { userId },
        select: { tagId: true },
      })
    ).map((t) => t.tagId),
  );

  // Azure SQL Basic では対話型トランザクションの既定 5 秒を超えることがあるため延長
  await prisma.$transaction(async (tx) => {
    // 出欠を pending 側に移行 (同一イベントの重複は仮アカウント側を優先)
    for (const attendance of provisionalUser.attendances) {
      const existing = await tx.attendance.findUnique({
        where: { userId_eventId: { userId, eventId: attendance.eventId } },
      });
      if (existing) {
        await tx.attendance.delete({ where: { id: existing.id } });
      }
      await tx.attendance.update({
        where: { id: attendance.id },
        data: { userId },
      });
    }

    if (provisionalUser.attendanceHistories.length > 0) {
      await tx.attendanceHistory.updateMany({
        where: { userId: provisionalUserId },
        data: { userId },
      });
    }

    // 仮アカウントのプロフィール情報を pending 側に反映 (role もそのまま受け継ぐ。
    // 仮アカウントが "visitor" なら pending → visitor、という運用)。
    await tx.user.update({
      where: { id: userId },
      data: {
        nickname: provisionalUser.nickname !== "名無し" ? provisionalUser.nickname : undefined,
        firstName: provisionalUser.firstName ?? undefined,
        lastName: provisionalUser.lastName ?? undefined,
        gender: provisionalUser.gender ?? undefined,
        birthdate: provisionalUser.birthdate ?? undefined,
        ageVisible: provisionalUser.ageVisible,
        comment: provisionalUser.comment ?? undefined,
        skillLevel: provisionalUser.skillLevel ?? undefined,
        adminNote: provisionalUser.adminNote ?? undefined,
      },
    });

    // 所属情報: pending 側の Membership に仮アカウントの role / プロフィールを反映
    const membershipData = {
      role: mergedRole,
      nickname: mergedNickname,
      gender: provisionalMembership?.gender ?? provisionalUser.gender ?? undefined,
      birthdate: provisionalMembership?.birthdate ?? provisionalUser.birthdate ?? undefined,
      ageVisible: provisionalMembership?.ageVisible ?? provisionalUser.ageVisible,
      comment: provisionalMembership?.comment ?? provisionalUser.comment ?? undefined,
      skillLevel: provisionalMembership?.skillLevel ?? provisionalUser.skillLevel ?? undefined,
      adminNote: provisionalMembership?.adminNote ?? provisionalUser.adminNote ?? undefined,
      priorityScore: provisionalMembership?.priorityScore ?? provisionalUser.priorityScore,
    };
    await tx.membership.upsert({
      where: { userId_tenantId: { userId, tenantId } },
      update: membershipData,
      create: { userId, tenantId, ...membershipData },
    });

    // メンバータグを引き継ぐ (重複は除く)
    for (const t of provisionalTags) {
      if (!pendingTagIds.has(t.tagId)) {
        await tx.userMemberTag.create({ data: { userId, tagId: t.tagId } });
      }
    }

    // 仮アカウントを参照する記録を pending 側へ付け替え
    await tx.tournamentResult.updateMany({
      where: { userId: provisionalUserId },
      data: { userId },
    });
    await tx.tournament.updateMany({
      where: { createdById: provisionalUserId },
      data: { createdById: userId },
    });
    await tx.event.updateMany({
      where: { createdById: provisionalUserId },
      data: { createdById: userId },
    });
    await tx.announcement.updateMany({
      where: { createdById: provisionalUserId },
      data: { createdById: userId },
    });
    await tx.message.updateMany({
      where: { senderId: provisionalUserId },
      data: { senderId: userId },
    });
    await tx.pointTransaction.updateMany({
      where: { userId: provisionalUserId },
      data: { userId },
    });

    // 仮アカウントに紐付く残りの行を先に削除 (SQL Server: NoAction の FK 対応)
    await tx.membership.deleteMany({ where: { userId: provisionalUserId } });
    await tx.userMemberTag.deleteMany({ where: { userId: provisionalUserId } });
    await tx.achievementUnlock.deleteMany({ where: { userId: provisionalUserId } });
    await tx.emailToken.deleteMany({ where: { userId: provisionalUserId } });
    await tx.invitationToken.deleteMany({ where: { userId: provisionalUserId } });
    await tx.announcementRead.deleteMany({ where: { userId: provisionalUserId } });

    // 仮アカウント本体を削除
    await tx.user.delete({ where: { id: provisionalUserId } });
  }, { maxWait: 10_000, timeout: 30_000 });

  return mergedRole;
}
