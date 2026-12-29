import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { permissions, UserRole } from "@/lib/permissions";
import { randomBytes } from "crypto";
import { getCurrentTenantMembership, tenantWhere } from "@/lib/tenant";

// POST /api/admin/invitations/[userId] - 招待トークン発行（再発行も可）
export async function POST(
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

    const user = await prisma.user.findUnique({ where: { id: userId } });
    const { tenantId, membership } = await getCurrentTenantMembership(userId);
    if (!user || !membership) {
      return NextResponse.json({ success: false, error: { code: "NOT_FOUND" } }, { status: 404 });
    }
    // 招待は LINE 未連携の仮アカウントにだけ発行できる (実ユーザーの乗っ取り防止)
    if (user.lineId) {
      return NextResponse.json(
        { success: false, error: { code: "INVALID", message: "LINE 連携済みのユーザーには招待を発行できません" } },
        { status: 400 },
      );
    }

    // 既存トークンを削除して新規発行
    await prisma.invitationToken.deleteMany({ where: { userId, tenantId } });

    const expiresAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000); // 3日間有効
    // URL に載る秘密値なので、推測不能な暗号学的乱数にする (cuid は秘密値向けではない)
    const token = randomBytes(32).toString("base64url");
    const invitation = await prisma.invitationToken.create({
      data: { userId, expiresAt, tenantId, token },
    });

    const baseUrl = process.env.NEXTAUTH_URL || "http://localhost:3000";
    const inviteUrl = `${baseUrl}/invite/${invitation.token}`;

    return NextResponse.json({ success: true, data: { token: invitation.token, inviteUrl, expiresAt } });
  } catch (error) {
    console.error("POST /api/admin/invitations error:", error);
    return NextResponse.json({ success: false, error: { code: "INTERNAL_ERROR" } }, { status: 500 });
  }
}

// GET /api/admin/invitations/[userId] - 現在の招待トークン取得
export async function GET(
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

    const tw = await tenantWhere();
    const invitation = await prisma.invitationToken.findFirst({ where: { userId, AND: [tw] } });
    if (!invitation) {
      return NextResponse.json({ success: true, data: null });
    }

    const baseUrl = process.env.NEXTAUTH_URL || "http://localhost:3000";
    const inviteUrl = `${baseUrl}/invite/${invitation.token}`;
    const isExpired = invitation.expiresAt < new Date();

    return NextResponse.json({
      success: true,
      data: { token: invitation.token, inviteUrl, expiresAt: invitation.expiresAt, isExpired },
    });
  } catch (error) {
    console.error("GET /api/admin/invitations error:", error);
    return NextResponse.json({ success: false, error: { code: "INTERNAL_ERROR" } }, { status: 500 });
  }
}

// DELETE /api/admin/invitations/[userId] - 招待トークン無効化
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

    const tw = await tenantWhere();
    await prisma.invitationToken.deleteMany({ where: { userId, AND: [tw] } });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("DELETE /api/admin/invitations error:", error);
    return NextResponse.json({ success: false, error: { code: "INTERNAL_ERROR" } }, { status: 500 });
  }
}
