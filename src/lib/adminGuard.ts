import { RequestHandler } from "express";
import { alertAdmin, escapeHtml } from "../services/email";
import prisma from "./prisma";

/**
 * 사이트 관리자 API 허용 IP (IDX 내부관리규정).
 * ADMIN_ALLOWED_IPS="1.2.3.4,10.0.0.0/24" - 정확한 주소나 IPv4 CIDR. 비우면 제한 없음
 * (설정 전에 배포해도 관리자가 갇히지 않게).
 */
const ALLOWED = (process.env.ADMIN_ALLOWED_IPS ?? "")
  .split(",")
  .map((v) => v.trim())
  .filter(Boolean);

const v4 = (ip: string) => {
  const p = ip.split(".").map(Number);
  return p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
    ? ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0
    : null;
};

export function ipAllowed(ip: string | undefined, allowed: string[] = ALLOWED): boolean {
  if (allowed.length === 0) return true;
  const addr = (ip ?? "").replace(/^::ffff:/, "");
  return allowed.some((rule) => {
    const [base, bits] = rule.split("/");
    if (bits == null) return base === addr;
    const a = v4(addr);
    const b = v4(base);
    const n = Number(bits);
    if (a == null || b == null || !(n >= 0 && n <= 32)) return false;
    const mask = n === 0 ? 0 : (~0 << (32 - n)) >>> 0;
    return (a & mask) === (b & mask);
  });
}

/**
 * 대량 조회 경보(⑨-6). 한 세션이 한 시간에 환자 기록을 BULK_VIEW_ALERT(기본 300)번
 * 넘게 열면 운영자에게 한 번 알린다. 막지는 않는다 - 진료 중 정상 사용을
 * 끊으면 안 되고, 알림을 받은 운영자가 감사 로그로 확인한다.
 * 로그인 확인보다 앞에 두므로 세션 키로 센다(DB 를 안 읽는다).
 *
 * ponytail: 횟수는 메모리 - 재시작하면 0. 서버가 여럿이 되면 Redis 로.
 */
const BULK_LIMIT = Number(process.env.BULK_VIEW_ALERT) || 300;
const HOUR = 60 * 60 * 1000;
const views = new Map<string, { start: number; n: number; alerted: boolean }>();

export const bulkViewWatch: RequestHandler = (req, _res, next) => {
  const key = req.get("Authorization")?.split(" ")[1];
  if (req.method !== "GET" || !key) return next();
  const now = Date.now();
  let v = views.get(key);
  if (v == null || now - v.start > HOUR) {
    v = { start: now, n: 0, alerted: false };
    views.set(key, v);
    // 오래된 칸 정리 - 세션이 계속 바뀌어도 맵이 끝없이 커지지 않게.
    if (views.size > 5000) for (const [k, x] of views) if (now - x.start > HOUR) views.delete(k);
  }
  v.n++;
  if (v.n > BULK_LIMIT && !v.alerted) {
    v.alerted = true;
    const ip = req.ip;
    prisma.session
      .findUnique({ where: { session_key: key }, select: { user: { select: { id: true, email: true } } } })
      .then((s) => {
        const who = s?.user.email ?? s?.user.id ?? "알 수 없음";
        console.warn(`[보안] 대량 조회: ${who} 한 시간에 ${BULK_LIMIT}건 초과 ip=${ip}`);
        return alertAdmin(
          `[보안] 환자 기록 대량 조회 - ${who}`,
          `<p>계정 <b>${escapeHtml(who)}</b> 이(가) 한 시간 안에 환자 기록을 ${BULK_LIMIT}번 넘게 조회했습니다.</p>
           <p>접속 IP: ${escapeHtml(ip ?? "알 수 없음")}<br/>마지막 요청: ${escapeHtml(req.originalUrl.split("?")[0])}</p>
           <p>관리자 페이지 감사 로그에서 확인해 주세요.</p>`,
        );
      })
      .catch(() => {});
  }
  next();
};

export const adminIpRequired: RequestHandler = (req, res, next) => {
  if (ipAllowed(req.ip)) return next();
  console.warn(`[보안] 허용되지 않은 IP 의 관리자 API 요청 ip=${req.ip} ${req.method} ${req.originalUrl.split("?")[0]}`);
  res.status(403).json({ message: "허용된 장소에서만 관리자 기능을 쓸 수 있습니다." });
};
