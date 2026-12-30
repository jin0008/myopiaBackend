import express from "express";
import zod from "zod";

import prisma from "../lib/prisma";
import { optionalMobileAuth } from "../lib/mobileAuth";
import { ADMIN_ALERT_TO, escapeHtml, sendEmail } from "../services/email";

const router = express.Router();

const schema = zod.object({
  /** 로그인하지 않았거나 계정에 이메일이 없을 때만 쓴다. */
  email: zod.string().trim().email().max(120).optional(),
  message: zod.string().trim().min(1).max(2000),
});

/**
 * POST /api/mobile/inquiry — 앱 문의.
 *
 * 메일 앱을 여는 방식은 메일 계정을 안 붙인 폰에서 주소만 보여 주고 끝났다.
 * 앱 안에서 받아 운영자에게 메일로 넘긴다. 답장 주소를 문의한 사람으로 두어
 * 운영자가 메일에서 '답장'만 누르면 되게 한다.
 *
 * 로그인했으면 계정 이메일을 서버가 찾는다 - 화면이 보낸 값을 믿지 않는다.
 * ponytail: DB 에 남기지 않고 메일로만 넘긴다. 메일 발송이 실패하면 문의가
 * 사라지므로 실패는 500 으로 알려 다시 보내게 한다. 건수가 늘어 목록·처리
 * 상태가 필요해지면 ad_inquiry 처럼 테이블을 둔다.
 */
router.post("/inquiry", optionalMobileAuth, async (req, res) => {
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ message: "입력을 확인해 주세요." });
    return;
  }
  const b = parsed.data;
  const user = req.mobileUser
    ? await prisma.user.findUnique({ where: { id: req.mobileUser.sub }, select: { email: true, nickname: true } })
    : null;
  const email = user?.email ?? b.email;
  if (!email) {
    res.status(400).json({ code: "email_required", message: "답변 받을 이메일을 입력해 주세요." });
    return;
  }

  const e = escapeHtml;
  try {
    await sendEmail(
      ADMIN_ALERT_TO,
      `[마이오닥 앱 문의] ${user?.nickname ?? email}`,
      `<p>앱에서 문의가 들어왔습니다.</p>
       <table cellpadding="4">
         <tr><td>회원</td><td>${user ? `${e(user.nickname ?? "(닉네임 없음)")} (로그인)` : "비회원"}</td></tr>
         <tr><td>이메일</td><td>${e(email)}</td></tr>
         <tr><td>내용</td><td>${e(b.message).replace(/\n/g, "<br />")}</td></tr>
       </table>
       <p>이 메일에 <b>답장</b>하면 ${e(email)} 로 바로 갑니다.</p>`,
      email,
    );
  } catch (err) {
    console.error("[inquiry] email failed", err);
    res.status(500).json({ message: "문의를 보내지 못했습니다. 잠시 후 다시 시도해 주세요." });
    return;
  }
  res.status(201).json({ ok: true });
});

export default router;
