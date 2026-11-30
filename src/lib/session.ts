import prisma from "./prisma";
import crypto from "crypto";
import express from "express";
import { noteLoginSuccess } from "./loginLock";

const sessionLengthMillis = 1000 * 60 * 60 * 24; // 1 day
/** 사이트 관리자 세션은 30분 무활동이면 끝난다(IDX 내부관리규정). */
export const ADMIN_IDLE_MINUTES = 30;
/** 로그인 화면 "로그인 상태 유지"를 고르면 그 브라우저는 14일 무활동까지 둔다. 관리자는 해당 없음. */
export const KEEP_SIGNED_IN_MINUTES = 14 * 24 * 60;

const lengthOf = (idle_minutes: number | null) =>
  idle_minutes != null ? idle_minutes * 60 * 1000 : sessionLengthMillis;

export function getAuthSession(req: express.Request) {
  const authorization = req.get("Authorization");
  if (authorization == null) return null;
  const splits = authorization.split(" ");
  if (splits[0] !== "Bearer" || !splits[1]) return null;

  const session_key = splits[1];

  return prisma.session
    .findUnique({
      where: {
        session_key: session_key,
      },
    })
    .then((result) => {
      if (result == null) return null;
      if (result.valid_until < new Date()) {
        prisma.session
          .delete({
            where: {
              session_key: session_key,
            },
          })
          .catch(() => {});

        return null;
      } else return result;
    });
}

/**
 * 로그인을 끝까지 마친 순간에만 부른다(비밀번호·2단계·소셜 모두). 그래서
 * 실패 횟수도 여기서 지운다 - 비밀번호 단계만 맞았다고 지우면, 비밀번호를
 * 아는 사람이 2단계 코드를 4번씩 끊어 가며 끝없이 맞춰 볼 수 있다.
 */
export async function generateSession(userId: string, keep = false) {
  const session_key = crypto.randomBytes(48).toString("hex");
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { is_site_admin: true },
  });
  const idle_minutes = user?.is_site_admin ? ADMIN_IDLE_MINUTES : keep ? KEEP_SIGNED_IN_MINUTES : null;
  await noteLoginSuccess("user", userId);

  return prisma.session.create({
    data: {
      session_key: session_key,
      valid_until: new Date(Date.now() + lengthOf(idle_minutes)),
      user_id: userId,
      idle_minutes,
    },
  });
}

export function clearSession(userId: string) {
  return prisma.session.deleteMany({
    where: {
      user_id: userId,
    },
  });
}

export function refreshSession(session: { id: string; idle_minutes: number | null }) {
  return prisma.session.update({
    where: {
      id: session.id,
    },
    data: {
      valid_until: new Date(Date.now() + lengthOf(session.idle_minutes)),
    },
  });
}

export const WrongArgumentsMessage = { message: "wrong arguments" };
