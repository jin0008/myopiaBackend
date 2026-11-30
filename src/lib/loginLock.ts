import { Prisma } from "@prisma/client";
import prisma from "./prisma";
import { alertAdmin, escapeHtml } from "../services/email";

/**
 * 로그인 5회 연속 실패 → 15분 잠금 (IDX 내부관리규정).
 *
 * authLimiter 는 IP 로 세서, IP 를 바꿔 가며 한 계정을 두드리면 못 막는다.
 * 그래서 계정에 센다. 잠긴 동안은 맞는 비밀번호도 받지 않는다 - 받으면
 * 잠금이 "틀린 것만 15분 쉬기"가 되어 맞춰 보기를 막지 못한다.
 * 실패 응답은 0.5초 늦춘다(사람은 못 느끼고, 자동 대입은 느려진다).
 */
export const MAX_LOGIN_FAILS = 5;
export const LOCK_MINUTES = 15;

type Table = "user" | "hospital_account";

export async function lockedMinutesLeft(table: Table, id: string): Promise<number | null> {
  const rows = await prisma.$queryRaw<{ until: Date | null }[]>`
    SELECT login_locked_until AS until FROM ${Prisma.raw(`"${table}"`)} WHERE id = ${id}::uuid`;
  const until = rows[0]?.until;
  if (until == null || until.getTime() <= Date.now()) return null;
  return Math.ceil((until.getTime() - Date.now()) / 60000);
}

export function lockedMessage(minutes: number) {
  return `로그인을 ${MAX_LOGIN_FAILS}번 잘못해서 계정이 잠겼습니다. ${minutes}분 뒤에 다시 시도해 주세요.`;
}

/**
 * 실패를 하나 센다. 다섯 번째면 잠그고 운영자에게 알린다(⑨-6 비정상 로그인 경보).
 * 한 줄 UPDATE 로 세야 동시에 들어온 실패가 서로를 덮지 않는다.
 */
export async function noteLoginFailure(
  table: Table,
  id: string,
  who: string,
  ip: string | undefined,
): Promise<void> {
  const rows = await prisma.$queryRaw<{ locked: boolean }[]>`
    UPDATE ${Prisma.raw(`"${table}"`)} SET
      login_locked_until = CASE WHEN login_failed_count + 1 >= ${MAX_LOGIN_FAILS}
        THEN now() + make_interval(mins => ${LOCK_MINUTES}::int) ELSE login_locked_until END,
      login_failed_count = CASE WHEN login_failed_count + 1 >= ${MAX_LOGIN_FAILS}
        THEN 0 ELSE login_failed_count + 1 END
    WHERE id = ${id}::uuid
    RETURNING (login_failed_count = 0) AS locked`;
  await new Promise((r) => setTimeout(r, 500));
  if (rows[0]?.locked) {
    console.warn(`[보안] 로그인 ${MAX_LOGIN_FAILS}회 실패로 잠금: ${table} ${who} ip=${ip}`);
    alertAdmin(
      `[보안] 로그인 ${MAX_LOGIN_FAILS}회 실패로 계정 잠금 - ${who}`,
      `<p>${escapeHtml(table === "user" ? "사용자" : "파트너")} 계정 <b>${escapeHtml(who)}</b> 이(가) 로그인을 ${MAX_LOGIN_FAILS}번 연속 실패해 ${LOCK_MINUTES}분간 잠겼습니다.</p>
       <p>접속 IP: ${escapeHtml(ip ?? "알 수 없음")}<br/>시각: ${new Date().toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })}</p>
       <p>본인이 아니라면 비밀번호 변경을 안내해 주세요.</p>`,
    );
  }
}

/** 성공하면 센 것을 지운다. 이미 0 이면 쓰지 않는다. */
export async function noteLoginSuccess(table: Table, id: string): Promise<void> {
  await prisma.$executeRaw`
    UPDATE ${Prisma.raw(`"${table}"`)} SET login_failed_count = 0, login_locked_until = NULL
    WHERE id = ${id}::uuid AND (login_failed_count > 0 OR login_locked_until IS NOT NULL)`;
}
