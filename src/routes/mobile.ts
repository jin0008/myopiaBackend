import express from "express";
import { lockedMessage, lockedMinutesLeft, noteLoginFailure, noteLoginSuccess } from "../lib/loginLock";
import { prescriptionDTO as hospitalPrescriptionDTO } from "./patientPrescription";
import { AD_RADIUS_KM, AD_SLOTS } from "../lib/adSlots";
import fs from "fs";
import multer from "multer";
import path from "path";
import bcrypt from "bcrypt";
import zod from "zod";
import { PrismaClientKnownRequestError } from "@prisma/client/runtime/library";
import { Prisma, sex as SexEnum, myopia_status as MyopiaStatusEnum } from "@prisma/client";

import prisma from "../lib/prisma";
import { noteWrongDob, resolveInvite } from "../services/linkInvite";
import { axialPercentile } from "../services/percentile";
import { validateRequestBody } from "../lib/middlewares";
import { linkAttemptLimiter } from "../lib/security";
import { expiredChatFiles } from "../lib/chatRetention";
import { citationsOf, stripReviewNotes } from "../lib/citations";
import {
  issueRefreshToken,
  rotateRefreshToken,
  requireMobileAuth,
  optionalMobileAuth,
  revokeAllRefreshTokens,
  signAccessToken,
  MobileJWTPayload,
} from "../lib/mobileAuth";
import {
  exchangeKakaoCode,
  verifySocialToken,
  SocialProvider,
} from "../lib/socialAuth";
import {
  assertTicket,
  issueCode,
  smsDelivery,
  SMS_CODE_TTL_MS,
  verifyCode,
  VerificationError,
} from "../services/emailVerification";
import { decryptOptional, decryptSymmetric, encryptSymmetric } from "../services/encrpytion";
import { hashRegistrationNumber } from "../lib/hash";
import { authorBlockFilter } from "../lib/blocks";
import { notify } from "../lib/notify";
import { hotScore, popularSince } from "../lib/ranking";
import { toDistrictAddress } from "../lib/kakaoPlaces";
import { APP_CONSENT_VERSION, CONSENT_VERSION, consentRows } from "../lib/consent";
import { isCommunityImageUrl } from "./communityUpload";
import { compareHospitalNames, hospitalDisplayName } from "../lib/hospitalName";
import { deleteAppAccount, suspensionMessage } from "../services/appAccount";

/**
 * Mobile API — mounted at /api/mobile in src/index.ts.
 *
 * Notes on the data model used here:
 *   - An "app user" is any user row that has a corresponding normal_user
 *     row. We ensure that row exists on signup / first social login so
 *     the role check is consistent.
 *   - "Children" are parent_child_link rows owned by the user.
 *   - "Hospital links" are child_hospital_link rows connecting a child
 *     profile to a real hospital patient record. Deleting a child only
 *     deletes the link rows — the hospital's patient + measurements stay.
 *   - Hospital linking verifies registration_number via the existing
 *     hash column and verifies date_of_birth by KMS-decrypting the
 *     stored ciphertext.
 */

const router = express.Router();

/* ------------------------------------------------------------------ *
 * Helpers                                                             *
 * ------------------------------------------------------------------ */

const REGULAR_ROLE = "regular_user" as const;

async function ensureNormalUser(userId: string): Promise<void> {
  await prisma.normal_user.upsert({
    where: { user_id: userId },
    update: {},
    create: { user_id: userId },
  });
}

type UserDTO = {
  id: string;
  username: string | null;
  /** 앱 안에서 보이는 이름. */
  nickname: string | null;
  email: string | null;
  role: "regular_user";
  createdAt: string;
  /** 이 계정으로 로그인하는 방법. 소셜로 시작하면 아이디·비밀번호가 없다. */
  authMethods: ("password" | "apple" | "google" | "kakao" | "naver")[];
  receiveEmailUpdates: boolean;
};

/**
 * 이메일은 저장·조회 모두 소문자로 맞춘다.
 *
 * 유니크 인덱스는 대소문자를 구분해서, 정규화하지 않으면 A@b.com 과
 * a@b.com 이 서로 다른 계정이 된다. 그러면 비밀번호 재설정이 계정을
 * 찾지 못하고, 중복을 막으려고 건 제약도 그냥 비켜간다.
 */
/** 휴대폰 번호. 숫자만 남겨 비교·저장한다 ("010-1234-5678" → "01012345678"). */
const MOBILE_RE = /^01[016789][0-9]{7,8}$/;
function digitsOnly(s: string): string {
  return s.replace(/\D/g, "");
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

async function userDTO(userId: string): Promise<UserDTO | null> {
  const u = await prisma.user.findUnique({
    where: { id: userId },
    include: { password_auth: true, oauth_identity: true },
  });
  if (u == null) return null;
  const authMethods: UserDTO["authMethods"] = [];
  if (u.password_auth != null) authMethods.push("password");
  for (const o of u.oauth_identity) {
    authMethods.push(o.provider as "apple" | "google" | "kakao" | "naver");
  }
  return {
    id: u.id,
    username: u.password_auth?.username ?? null,
    nickname: u.nickname,
    email: u.email,
    role: REGULAR_ROLE,
    createdAt: u.created_at.toISOString(),
    authMethods,
    receiveEmailUpdates: u.receive_email_updates,
  };
}

/** 한글·영문·숫자 2~12자. 기존 계정에서 옮겨 온 이름은 이 규칙 밖일 수 있다. */
const NICKNAME_RE = /^[가-힣a-zA-Z0-9]{2,12}$/;

async function nicknameTaken(nickname: string): Promise<boolean> {
  return (await prisma.user.findUnique({ where: { nickname } })) != null;
}

/**
 * 소셜 가입자의 첫 닉네임. 이메일 앞부분을 쓰고, 겹치면 숫자를 붙인다
 * (마이그레이션 20261013120000 과 같은 규칙).
 */
async function freeNickname(email: string | null): Promise<string> {
  // 애플 '이메일 가리기' 주소는 앞부분이 무작위 글자라 이름이 될 수 없다.
  const usable = email != null && !email.endsWith("@privaterelay.appleid.com");
  const base = (usable ? email.split("@")[0] : "") || "회원";
  // ponytail: 동시에 같은 이름으로 가입하면 유니크에 걸려 한쪽이 실패한다. 드물어서 재시도는 두지 않았다.
  for (let n = 1; ; n++) {
    const cand = n === 1 ? base : `${base}${n}`;
    if (!(await nicknameTaken(cand))) return cand;
  }
}

async function issueAuthResponse(userId: string) {
  const { token, expiresIn } = signAccessToken({
    sub: userId,
    role: REGULAR_ROLE,
  });
  const refreshToken = await issueRefreshToken(userId);
  const user = await userDTO(userId);
  return {
    user,
    accessToken: token,
    refreshToken,
    accessTokenExpiresIn: expiresIn,
  };
}

function requireAppUser(req: express.Request): MobileJWTPayload {
  // Cast is safe: requireMobileAuth has already populated this.
  return req.mobileUser!;
}

/**
 * Discriminated union representing the two ways a child can be associated
 * with the requesting parent user:
 *
 *   - "app"  → a row in `parent_child_link` (created via the iOS app's
 *              "add child" flow). Has a nickname/DOB/sex and may be
 *              connected to multiple hospitals via child_hospital_link.
 *   - "web"  → a row in `user_patient` (created via the existing
 *              myopiamanage.org "register child" flow on the web). Has
 *              a single linked patient row (1 hospital).
 *
 * The `childId` is the unique identifier the iOS app exposes externally:
 *   - for app-source: parent_child_link.id
 *   - for web-source: patient.id
 * UUIDs are globally unique so no namespace collision is possible.
 */
type OwnedChild =
  | { source: "app"; childId: string; userId: string; appLink: { id: string; user_id: string; nickname: string; date_of_birth: Date; sex: SexEnum; is_self: boolean } }
  | { source: "web"; childId: string; userId: string; patientId: string };

/**
 * Resolves a childId for the requesting user, transparently looking in
 * both `parent_child_link` (app-source) and `user_patient` (web-source).
 * Returns null if no match was found or the child does not belong to
 * the user.
 */
async function findOwnedChild(
  childId: string,
  userId: string,
): Promise<OwnedChild | null> {
  // 1) App-source: parent_child_link
  const appLink = await prisma.parent_child_link.findUnique({
    where: { id: childId },
  });
  if (appLink != null && appLink.user_id === userId) {
    return { source: "app", childId: appLink.id, userId, appLink };
  }
  // 2) Web-source: user_patient (myopiamanage.org "register child")
  const userPatient = await prisma.user_patient.findUnique({
    where: { user_id_patient_id: { user_id: userId, patient_id: childId } },
  });
  if (userPatient != null) {
    return { source: "web", childId, userId, patientId: childId };
  }
  return null;
}

/** Compatibility shim — keep the old name working while we migrate
 *  call sites. Returns the underlying `parent_child_link` row for app
 *  sources and `null` for web sources. New code should use
 *  `findOwnedChild` directly.
 */
async function loadOwnedChild(userId: string, childId: string) {
  const owned = await findOwnedChild(childId, userId);
  if (owned == null) return null;
  if (owned.source !== "app") return null;
  return owned.appLink;
}
async function getOwnedChild(childId: string, userId: string) {
  return loadOwnedChild(userId, childId);
}

/**
 * Returns the patient ids for every hospital that a given child is
 * linked to, regardless of source.
 *
 *   - app-source children fan out across `child_hospital_link` rows
 *     (status: active).
 *   - web-source children resolve to the single linked patient (the
 *     1:1 mapping enforced by the web's user_patient flow).
 */
async function linkedPatientIds(childOrId: OwnedChild | string): Promise<
  { patientId: string; hospitalId: string; hospitalName: string }[]
> {
  // Backwards-compat: callers that passed a raw childId continue to
  // work as if it's an app-source child (which was the only case the
  // old signature supported).
  if (typeof childOrId === "string") {
    const links = await prisma.child_hospital_link.findMany({
      where: { parent_child_link_id: childOrId, status: "active" },
      include: { hospital: { select: { id: true, name: true, name_ko: true } } },
    });
    return links.map((l) => ({
      patientId: l.patient_id,
      hospitalId: l.hospital_id,
      hospitalName: hospitalDisplayName(l.hospital),
    }));
  }

  if (childOrId.source === "web") {
    const patient = await prisma.patient.findUnique({
      where: { id: childOrId.patientId },
      include: { hospital: { select: { id: true, name: true, name_ko: true } } },
    });
    if (patient == null) return [];
    return [
      {
        patientId: patient.id,
        hospitalId: patient.hospital_id,
        hospitalName: hospitalDisplayName(patient.hospital),
      },
    ];
  }

  // app-source
  const links = await prisma.child_hospital_link.findMany({
    where: { parent_child_link_id: childOrId.childId, status: "active" },
    include: { hospital: { select: { id: true, name: true, name_ko: true } } },
  });
  return links.map((l) => ({
    patientId: l.patient_id,
    hospitalId: l.hospital_id,
    hospitalName: hospitalDisplayName(l.hospital),
  }));
}

/* ------------------------------------------------------------------ *
 * Auth                                                                *
 * ------------------------------------------------------------------ */

const signupSchema = zod.object({
  nickname: zod.string().trim().regex(NICKNAME_RE).optional(),
  /** 닉네임 이전의 앱(웹 배포 전 잠깐)이 보내는 값. 닉네임으로 받는다. */
  username: zod.string().trim().regex(/^[a-zA-Z0-9]+$/).optional(),
  password: zod.string().min(8),
  email: zod.string().email(),
  phone: zod.string().transform(digitsOnly).pipe(zod.string().regex(MOBILE_RE)),
  /** /auth/phone/verify-code 가 준 티켓. 이게 없으면 가입이 끝나지 않는다. */
  verificationTicket: zod.string().nonempty(),
  receive_email_updates: zod.boolean().optional(),
});

/**
 * GET /api/mobile/auth/username-available?username=...
 *
 * 가입 버튼을 눌러야 중복을 알 수 있었다. 아이디를 정하고 이메일 인증까지
 * 마친 뒤에 거절당하면, 사용자는 어느 칸이 문제인지 모른 채 처음으로 돌아간다.
 *
 * 아이디가 쓰이는지 알려주는 것은 곧 그 아이디의 존재를 알려주는 것이다.
 * 다만 가입 시도로도 같은 사실이 드러나고, 아이디만으로는 로그인할 수 없다.
 * 감춰서 얻는 것보다 입력 중에 알려주는 편이 낫다고 봤다.
 */
/** GET /api/mobile/auth/nickname-available?nickname=... */
router.get("/auth/nickname-available", async (req, res) => {
  const nickname = String(req.query.nickname ?? "").trim();
  if (!NICKNAME_RE.test(nickname)) {
    res.status(400).json({ error: "invalid nickname", code: "validation_error" });
    return;
  }
  res.json({ available: !(await nicknameTaken(nickname)) });
});

router.get("/auth/username-available", async (req, res) => {
  const username = String(req.query.username ?? "").trim();
  if (!/^[a-zA-Z0-9]{1,}$/.test(username)) {
    res.status(400).json({ error: "invalid username", code: "validation_error" });
    return;
  }
  const taken = await prisma.password_auth.findUnique({ where: { username } });
  res.json({ available: taken == null });
});

const sendCodeSchema = zod.object({ email: zod.string().email() });

/** POST /api/mobile/auth/email/send-code — 인증번호 발송. */
router.post(
  "/auth/email/send-code",
  validateRequestBody(sendCodeSchema),
  async (req, res) => {
    const { email } = req.body as zod.infer<typeof sendCodeSchema>;
    // 이미 가입된 주소인지 여기서 알려준다. 코드를 받고 다 입력한 뒤
    // 마지막에 "이미 가입됨"을 보는 것보다 낫다.
    const taken = await prisma.user.findUnique({
      where: { email: normalizeEmail(email) },
    });
    if (taken != null) {
      res
        .status(409)
        .json({ error: "이미 가입된 이메일입니다.", code: "conflict" });
      return;
    }
    try {
      await issueCode(email, "signup");
      res.status(202).json({ ok: true });
    } catch (e) {
      if (e instanceof VerificationError) {
        res.status(429).json({ error: e.message, code: e.code });
        return;
      }
      throw e;
    }
  },
);

const verifyCodeSchema = zod.object({
  email: zod.string().email(),
  code: zod.string().regex(/^[0-9]{6}$/),
});

const phoneSchema = zod.string().transform(digitsOnly).pipe(zod.string().regex(MOBILE_RE));
const sendPhoneCodeSchema = zod.object({ phone: phoneSchema });
const verifyPhoneCodeSchema = zod.object({
  phone: phoneSchema,
  code: zod.string().regex(/^[0-9]{6}$/),
});

/**
 * POST /api/mobile/auth/phone/send-code — 가입용 문자 인증번호.
 *
 * 앱 가입은 휴대폰으로 본인 확인을 한다. 이메일은 로그인·비밀번호 찾기에
 * 그대로 쓴다. 코드·티켓은 이메일과 같은 저장소를 쓰고 받는 곳만 번호다.
 */
router.post(
  "/auth/phone/send-code",
  validateRequestBody(sendPhoneCodeSchema),
  async (req, res) => {
    const { phone } = req.body as zod.infer<typeof sendPhoneCodeSchema>;
    if ((await prisma.user.findUnique({ where: { phone } })) != null) {
      res.status(409).json({ error: "이미 가입된 휴대폰 번호입니다.", code: "conflict" });
      return;
    }
    try {
      await issueCode(phone, "signup", smsDelivery, SMS_CODE_TTL_MS);
      res.status(202).json({ ok: true });
    } catch (e) {
      if (e instanceof VerificationError) {
        res.status(429).json({ error: e.message, code: e.code });
        return;
      }
      throw e;
    }
  },
);

/** POST /api/mobile/auth/phone/verify-code — 확인 후 가입용 티켓 발급. */
router.post(
  "/auth/phone/verify-code",
  validateRequestBody(verifyPhoneCodeSchema),
  async (req, res) => {
    const { phone, code } = req.body as zod.infer<typeof verifyPhoneCodeSchema>;
    try {
      res.json({ verificationTicket: await verifyCode(phone, code, "signup") });
    } catch (e) {
      if (e instanceof VerificationError) {
        res.status(400).json({ error: e.message, code: e.code });
        return;
      }
      throw e;
    }
  },
);

/** POST /api/mobile/auth/email/verify-code — 확인 후 가입용 티켓 발급. */
router.post(
  "/auth/email/verify-code",
  validateRequestBody(verifyCodeSchema),
  async (req, res) => {
    const { email, code } = req.body as zod.infer<typeof verifyCodeSchema>;
    try {
      const ticket = await verifyCode(email, code, "signup");
      res.json({ verificationTicket: ticket });
    } catch (e) {
      if (e instanceof VerificationError) {
        res.status(400).json({ error: e.message, code: e.code });
        return;
      }
      throw e;
    }
  },
);

router.post(
  "/auth/signup",
  validateRequestBody(signupSchema),
  async (req, res) => {
    const data = req.body as zod.infer<typeof signupSchema>;
    try {
      assertTicket(data.verificationTicket, data.phone, "signup");
    } catch (e) {
      if (e instanceof VerificationError) {
        res.status(400).json({ error: e.message, code: "validation_error" });
        return;
      }
      throw e;
    }
    const nickname = data.nickname ?? data.username;
    if (nickname == null) {
      res.status(400).json({ error: "닉네임을 입력해 주세요.", code: "validation_error" });
      return;
    }
    const hash = await bcrypt.hash(data.password, 12);
    const email = normalizeEmail(data.email);

    try {
      const user = await prisma.user.create({
        data: {
          email,
          phone: data.phone,
          nickname,
          // 가입 화면에서 닉네임과 이메일을 직접 정했다. 확인 창을 띄울 필요가 없다.
          profile_confirmed_at: new Date(),
          receive_email_updates: data.receive_email_updates ?? false,
          // 로그인은 이메일로 한다. password_auth.username 은 비울 수 없고 겹치면
          // 안 되는 칸이라 이메일을 넣어 둔다 - 이메일도 이미 겹치지 않는다.
          password_auth: {
            create: {
              username: email,
              hash,
            },
          },
          normal_user: { create: {} },
        },
      });
      const body = await issueAuthResponse(user.id);
      res.status(201).json(body);
    } catch (e) {
      if (e instanceof PrismaClientKnownRequestError && e.code === "P2002") {
        // 닉네임·이메일·휴대폰 모두 유니크다. 어느 쪽이 걸렸는지 알려주지 않으면
        // 사용자는 멀쩡한 값을 계속 고쳐 보게 된다.
        const on = (field: string) =>
          (e.meta?.target as string[] | undefined)?.some((t) => t.includes(field));
        res.status(400).json({
          error: on("nickname")
            ? "이미 사용 중인 닉네임입니다."
            : on("phone")
              ? "이미 가입된 휴대폰 번호입니다."
              : "이미 가입된 이메일입니다.",
          code: "validation_error",
        });
        return;
      }
      throw e;
    }
  },
);

const loginSchema = zod.object({
  email: zod.string().trim().nonempty().optional(),
  /** 이메일 로그인 이전 앱이 보내는 값. 예전 아이디로도 계속 들어올 수 있다. */
  username: zod.string().trim().nonempty().optional(),
  password: zod.string().nonempty(),
});

router.post("/auth/login", validateRequestBody(loginSchema), async (req, res) => {
  const { email, username, password } = req.body as zod.infer<typeof loginSchema>;
  const id = email ?? username ?? "";
  // 이메일로 로그인한다. '@' 가 없으면 예전 아이디로 본다 - 이메일 없이 아이디만
  // 있는 오래된 계정과, 습관대로 아이디를 넣는 사람이 막히지 않게.
  const auth = id.includes("@")
    ? (
        await prisma.user.findUnique({
          where: { email: normalizeEmail(id) },
          include: { password_auth: { include: { user: true } } },
        })
      )?.password_auth ?? null
    : await prisma.password_auth.findUnique({
        where: { username: id },
        include: { user: true },
      });
  if (auth == null) {
    res.status(401).json({ error: "invalid credentials", code: "unauthorized" });
    return;
  }
  // 잠긴 동안은 맞는 비밀번호도 받지 않는다(lib/loginLock).
  const left = await lockedMinutesLeft("user", auth.user.id);
  if (left != null) {
    res.status(423).json({ error: lockedMessage(left), code: "locked" });
    return;
  }
  const ok = await bcrypt.compare(password, auth.hash);
  if (!ok) {
    await noteLoginFailure("user", auth.user.id, id, req.ip);
    res.status(401).json({ error: "invalid credentials", code: "unauthorized" });
    return;
  }
  await noteLoginSuccess("user", auth.user.id);
  const suspendedLogin = await suspensionMessage(auth.user.id);
  if (suspendedLogin != null) {
    res.status(403).json({ error: suspendedLogin, code: "suspended" });
    return;
  }
  await ensureNormalUser(auth.user.id);
  res.json(await issueAuthResponse(auth.user.id));
});

/* ------------------------------------------------------------------ *
 * 비밀번호 재설정                                                       *
 *                                                                    *
 * 계정이 있는지 없는지를 그대로 알려준다. 감추는 편이 원칙이지만,
 * 가입 쪽에서 이미 "이미 가입된 이메일입니다"로 같은 사실을 드러내고
 * 있어 여기만 감추면 얻는 것이 없다. 대신 못 찾았을 때 사용자가 오타를
 * 바로 알아챌 수 있다.
 * ------------------------------------------------------------------ */

/** POST /api/mobile/auth/password/send-code */
router.post(
  "/auth/password/send-code",
  validateRequestBody(sendCodeSchema),
  async (req, res) => {
    const { email } = req.body as zod.infer<typeof sendCodeSchema>;
    const user = await prisma.user.findUnique({
      where: { email: normalizeEmail(email) },
      include: { password_auth: true },
    });
    if (user == null) {
      res
        .status(404)
        .json({ error: "가입되지 않은 이메일입니다.", code: "not_found" });
      return;
    }
    // 소셜로만 가입하면 바꿀 비밀번호 자체가 없다. 코드를 보내봐야
    // 마지막 단계에서 막히므로 여기서 알려준다.
    if (user.password_auth == null) {
      res.status(409).json({
        error:
          "소셜 로그인으로 가입한 계정입니다. 가입할 때 사용한 방법으로 로그인해 주세요.",
        code: "conflict",
      });
      return;
    }
    try {
      await issueCode(email, "reset");
      res.status(202).json({ ok: true });
    } catch (e) {
      if (e instanceof VerificationError) {
        res.status(429).json({ error: e.message, code: e.code });
        return;
      }
      throw e;
    }
  },
);

/** POST /api/mobile/auth/password/verify-code */
router.post(
  "/auth/password/verify-code",
  validateRequestBody(verifyCodeSchema),
  async (req, res) => {
    const { email, code } = req.body as zod.infer<typeof verifyCodeSchema>;
    try {
      const verificationTicket = await verifyCode(email, code, "reset");
      // 아이디 찾기를 따로 만들지 않는다. 이 주소의 주인임을 방금 증명했으니
      // 아이디를 알려줘도 되고, 비밀번호를 잊은 사람은 아이디도 같이 잊는다.
      // 소셜로만 가입한 계정은 아이디가 없어 null 이 되고, 화면은 그때
      // 아이디 칸을 그리지 않는다.
      const user = await prisma.user.findUnique({
        where: { email: normalizeEmail(email) },
        include: { password_auth: true },
      });
      res.json({
        verificationTicket,
        username: user?.password_auth?.username ?? null,
      });
    } catch (e) {
      if (e instanceof VerificationError) {
        res.status(400).json({ error: e.message, code: e.code });
        return;
      }
      throw e;
    }
  },
);

const resetSchema = zod.object({
  email: zod.string().email(),
  verificationTicket: zod.string().nonempty(),
  password: zod.string().min(8),
});

/** POST /api/mobile/auth/password/reset */
router.post(
  "/auth/password/reset",
  validateRequestBody(resetSchema),
  async (req, res) => {
    const d = req.body as zod.infer<typeof resetSchema>;
    try {
      assertTicket(d.verificationTicket, d.email, "reset");
    } catch (e) {
      if (e instanceof VerificationError) {
        res.status(400).json({ error: e.message, code: "validation_error" });
        return;
      }
      throw e;
    }
    const user = await prisma.user.findUnique({
      where: { email: normalizeEmail(d.email) },
      include: { password_auth: true },
    });
    if (user?.password_auth == null) {
      res
        .status(404)
        .json({ error: "가입되지 않은 이메일입니다.", code: "not_found" });
      return;
    }
    await prisma.password_auth.update({
      where: { user_id: user.id },
      data: { hash: await bcrypt.hash(d.password, 12) },
    });
    // 비밀번호를 바꾸는 이유의 절반은 남이 들어와 있을지 모른다는 걱정이다.
    // 기존 세션을 그대로 두면 그 걱정이 해결되지 않는다.
    await revokeAllRefreshTokens(user.id);
    res.json({ ok: true });
  },
);

const socialSchema = zod.object({
  provider: zod.enum(["apple", "google", "kakao", "naver"]),
  token: zod.string().nonempty(),
  // 웹 카카오만: 있으면 token 은 인가 코드이고, 서버가 토큰으로 바꾼다.
  redirect_uri: zod.string().url().optional(),
  // 이메일은 받지 않는다. 받던 때는 그 주소로 기존 계정을 찾아 이 로그인을 붙였다 -
  // 남의 주소를 적어 보내면 남의 계정으로 들어갔다. 이메일은 제공자가 확인해 준
  // identity.email 만 쓴다. (zod 는 모르는 키를 버리므로 보내도 무시된다.)
  receive_email_updates: zod.boolean().optional(),
});

router.post(
  "/auth/social",
  validateRequestBody(socialSchema),
  async (req, res) => {
    const body = req.body as zod.infer<typeof socialSchema>;
    let identity;
    try {
      const token =
        body.provider === "kakao" && body.redirect_uri != null
          ? await exchangeKakaoCode(body.token, body.redirect_uri)
          : body.token;
      identity = await verifySocialToken(body.provider as SocialProvider, token);
    } catch (e) {
      res
        .status(401)
        .json({ error: "provider token rejected", code: "unauthorized" });
      return;
    }

    // Find-or-create user via oauth_identity(provider, subject).
    const existing = await prisma.oauth_identity.findUnique({
      where: {
        provider_subject: {
          provider: body.provider,
          subject: identity.subject,
        },
      },
    });

    let userId: string;
    if (existing) {
      userId = existing.user_id;

      // 이미 있는 계정에 이메일이 비어 있고 이번에 제공자가 주면 채운다.
      //
      // 카카오는 비즈니스 인증 전까지 이메일을 주지 않아, 그 사이에 가입한
      // 계정은 이메일이 비어 있다. 채우지 않으면 인증이 통과한 뒤에도
      // 그 계정만 영영 비어 있고, 그 사람은 아이디·비밀번호 찾기를 쓸 수
      // 없다 - 아이 기록이 쌓인 계정을 복구할 길이 없다는 뜻이다.
      //
      // 다른 계정이 이미 쓰는 주소면 건드리지 않는다. 여기서 계정을 합치는
      // 것은 로그인 요청이 할 일이 아니고, 잘못 합치면 되돌릴 수 없다.
      const providerEmail =
        identity.email != null ? normalizeEmail(identity.email) : null;
      if (providerEmail != null) {
        const me = await prisma.user.findUnique({ where: { id: userId } });
        if (me != null && me.email == null) {
          const taken = await prisma.user.findUnique({
            where: { email: providerEmail },
          });
          if (taken == null) {
            // 이메일이 없어 '회원'+숫자로 지어 둔 닉네임이면, 이메일이 생긴 김에 그 앞부분으로
            // 바꾼다. 사람이 이미 확인한 닉네임이면 그대로 둔다.
            const placeholderName =
              me.profile_confirmed_at == null && /^회원[0-9]*$/.test(me.nickname ?? "");
            await prisma.user.update({
              where: { id: userId },
              data: {
                email: providerEmail,
                ...(placeholderName ? { nickname: await freeNickname(providerEmail) } : {}),
              },
            });
          }
        }
      }
    } else {
      const email = identity.email != null ? normalizeEmail(identity.email) : null;

      // 같은 주소로 이미 만든 계정이 있으면 그 계정에 이 로그인 방법을
      // 덧붙인다. 새로 만들면 email 유니크에 걸려 로그인 자체가 실패하고,
      // 유니크를 풀면 한 사람이 계정 두 개로 갈라져 아이 기록이 나뉜다.
      //
      // 주소가 그 사람 것이라는 근거는 제공자에게 있다 - 애플·구글·카카오·
      // 네이버 모두 자기가 확인한 주소만 내려준다.
      const sameEmail =
        email != null
          ? await prisma.user.findUnique({ where: { email } })
          : null;

      // 휴대폰으로 가입한 계정은 이메일을 인증하지 않았다. 남의 주소로 먼저 가입해
      // 두고 주인이 소셜로 들어오길 기다리면, 주인의 로그인이 그 계정에 붙어
      // 주인이 쌓은 아이 기록을 가입한 쪽이 본다. 그런 계정에는 붙이지 않는다.
      if (sameEmail != null && sameEmail.phone != null) {
        res.status(409).json({
          error: "이미 이 이메일로 가입된 계정이 있습니다. 이메일과 비밀번호로 로그인해 주세요.",
          code: "email_account_exists",
        });
        return;
      }

      if (sameEmail != null) {
        await prisma.oauth_identity.create({
          data: {
            user_id: sameEmail.id,
            provider: body.provider,
            subject: identity.subject,
          },
        });
        userId = sameEmail.id;
      } else {
        const created = await prisma.user.create({
          data: {
            email,
            nickname: await freeNickname(email),
            receive_email_updates: body.receive_email_updates ?? false,
            normal_user: { create: {} },
            oauth_identity: {
              create: {
                provider: body.provider,
                subject: identity.subject,
              },
            },
          },
        });
        userId = created.id;
      }
    }
    await ensureNormalUser(userId);
    const suspendedSocial = await suspensionMessage(userId);
    if (suspendedSocial != null) {
      res.status(403).json({ error: suspendedSocial, code: "suspended" });
      return;
    }
    res.json(await issueAuthResponse(userId));
  },
);

const refreshSchema = zod.object({ refreshToken: zod.string().nonempty() });

router.post(
  "/auth/refresh",
  validateRequestBody(refreshSchema),
  async (req, res) => {
    const { refreshToken } = req.body as zod.infer<typeof refreshSchema>;
    try {
      const { userId, newRefreshToken } = await rotateRefreshToken(refreshToken);
      // 정지는 토큰을 모두 지우므로 보통 여기까지 오지 않지만, 정지와 갱신이
      // 엇갈리는 순간을 막는다.
      if ((await suspensionMessage(userId)) != null) {
        res.status(401).json({ error: "suspended", code: "suspended" });
        return;
      }
      const { token, expiresIn } = signAccessToken({
        sub: userId,
        role: REGULAR_ROLE,
      });
      res.json({
        accessToken: token,
        refreshToken: newRefreshToken,
        accessTokenExpiresIn: expiresIn,
      });
    } catch {
      res.status(401).json({ error: "invalid refresh", code: "unauthorized" });
    }
  },
);

const nicknameSchema = zod.object({ nickname: zod.string().trim().regex(NICKNAME_RE) });

/** PATCH /api/mobile/auth/me/nickname — 닉네임 바꾸기. */
router.patch(
  "/auth/me/nickname",
  requireMobileAuth,
  validateRequestBody(nicknameSchema),
  async (req, res) => {
    const user = requireAppUser(req);
    const { nickname } = req.body as zod.infer<typeof nicknameSchema>;
    try {
      await prisma.user.update({ where: { id: user.sub }, data: { nickname } });
    } catch (e) {
      if (e instanceof PrismaClientKnownRequestError && e.code === "P2002") {
        res.status(409).json({ error: "이미 사용 중인 닉네임입니다.", code: "conflict" });
        return;
      }
      throw e;
    }
    res.json(await userDTO(user.sub));
  },
);

const profileSchema = zod.object({
  nickname: zod.string().trim().regex(NICKNAME_RE),
  /** 소셜이 이메일을 주지 않았거나 다른 주소를 쓰려 할 때만. 인증 티켓이 함께 와야 한다. */
  email: zod.string().email().optional(),
  verificationTicket: zod.string().nonempty().optional(),
});

/**
 * PATCH /api/mobile/auth/me/profile — 소셜 첫 가입 뒤 닉네임·이메일 확인.
 *
 * 소셜로 들어오면 서버가 이메일 앞부분으로 닉네임을 지어 그대로 가입시켰다. 사람이 고른
 * 적 없는 이름(회원13 같은)으로 커뮤니티에 글이 올라가고, 이메일도 본 적이 없어 비밀번호
 * 찾기 안내가 어디로 가는지 몰랐다. 앱이 한 번 보여 주고 여기서 확정한다.
 *
 * 이메일을 새로 넣거나 바꿀 때는 가입과 같은 인증(send-code/verify-code)을 거친 티켓이
 * 있어야 한다 - 남의 주소를 적어 넣으면 그 사람이 우리 메일을 받는다.
 */
router.patch(
  "/auth/me/profile",
  requireMobileAuth,
  validateRequestBody(profileSchema),
  async (req, res) => {
    const user = requireAppUser(req);
    const d = req.body as zod.infer<typeof profileSchema>;
    const current = await prisma.user.findUnique({ where: { id: user.sub }, select: { email: true } });
    const newEmail = d.email != null ? normalizeEmail(d.email) : null;
    if (newEmail != null && newEmail !== current?.email) {
      try {
        assertTicket(d.verificationTicket ?? "", newEmail, "signup");
      } catch (e) {
        if (e instanceof VerificationError) {
          res.status(400).json({ error: e.message, code: "validation_error" });
          return;
        }
        throw e;
      }
    }
    if (newEmail == null && current?.email == null) {
      // 이메일이 하나도 없으면 비밀번호·계정 찾기 안내를 보낼 곳이 없다.
      res.status(400).json({ error: "이메일을 등록해 주세요.", code: "validation_error" });
      return;
    }
    try {
      await prisma.user.update({
        where: { id: user.sub },
        data: {
          nickname: d.nickname,
          ...(newEmail != null ? { email: newEmail } : {}),
          profile_confirmed_at: new Date(),
        },
      });
    } catch (e) {
      if (e instanceof PrismaClientKnownRequestError && e.code === "P2002") {
        const onEmail = (e.meta?.target as string[] | undefined)?.some((t) => t.includes("email"));
        res.status(409).json({
          error: onEmail ? "이미 가입된 이메일입니다." : "이미 사용 중인 닉네임입니다.",
          code: "conflict",
        });
        return;
      }
      throw e;
    }
    res.json(await userDTO(user.sub));
  },
);

router.post("/auth/logout", requireMobileAuth, async (req, res) => {
  const user = requireAppUser(req);
  await revokeAllRefreshTokens(user.sub);
  res.json({ ok: true });
});

router.get("/auth/me", requireMobileAuth, async (req, res) => {
  const user = requireAppUser(req);
  const dto = await userDTO(user.sub);
  if (dto == null) {
    res.status(404).json({ error: "user not found", code: "not_found" });
    return;
  }
  // 필수 동의(약관·개인정보)가 지금 판본으로 둘 다 있어야 통과다. 앱은 이걸
  // 보고 동의 화면을 띄운다. 가입 경로(이메일·소셜)를 가리지 않고, 동의가
  // 생기기 전에 가입한 사람과 문서가 바뀐 뒤의 사람도 여기서 함께 걸린다.
  const agreed = await prisma.user_consent.count({
    where: {
      user_id: user.sub,
      version: APP_CONSENT_VERSION,
      agreed: true,
      consent_type: { in: ["terms_of_service", "privacy_policy"] },
    },
  });
  // 소셜로 처음 들어와 서버가 지어 준 닉네임을 아직 확인하지 않았다. 앱이 확인 창을 띄운다.
  const me = await prisma.user.findUnique({
    where: { id: user.sub },
    select: { profile_confirmed_at: true },
  });
  res.json({ ...dto, needsConsent: agreed < 2, needsProfile: me?.profile_confirmed_at == null });
});

const consentSchema = zod.object({
  agree_terms: zod.literal(true),
  agree_privacy: zod.literal(true),
  agree_marketing: zod.boolean().optional(),
});

router.post(
  "/auth/consent",
  requireMobileAuth,
  validateRequestBody(consentSchema),
  async (req, res) => {
    const user = requireAppUser(req);
    const agreeMarketing = (req.body as zod.infer<typeof consentSchema>).agree_marketing ?? false;
    // 같은 판본을 다시 보내도 줄이 늘지 않게 지우고 쓴다.
    // receive_email_updates 는 건드리지 않는다. 그 값은 의료진의 병원 알림
    // 메일도 켜고 끄므로(notification.ts), 의사가 앱에서 마케팅을 비우면
    // 병원 알림까지 끊긴다. 마케팅 동의는 이 기록으로만 남긴다.
    await prisma.$transaction([
      prisma.user_consent.deleteMany({
        where: { user_id: user.sub, version: APP_CONSENT_VERSION },
      }),
      prisma.user_consent.createMany({
        data: consentRows(APP_CONSENT_VERSION, agreeMarketing).map((r) => ({
          ...r,
          user_id: user.sub,
        })),
      }),
    ]);
    res.json({ ok: true });
  },
);

/**
 * DELETE /api/mobile/auth/me — 회원 탈퇴.
 *
 * 애플은 계정을 만들 수 있는 앱에 앱 안에서의 계정 삭제를 요구한다
 * (App Store Review Guideline 5.1.1(v)).
 *
 * user 행을 지우면 FK 가 CASCADE 인 것들은 따라 지워진다. 문제는 커뮤니티
 * 투표·후기·신고·차단·알림 테이블인데, 이들은 user_id 를 들고 있으면서도
 * user 로의 FK 가 없다. 그냥 user 를 지우면 지워지지 않고 남아, 탈퇴한
 * 사람의 후기 본문과 user_id 가 계속 조회된다. 그래서 먼저 손으로 지운다.
 *
 * 반대로 지우지 않는 것도 있다. patient·measurement·refractive_error 의
 * creator_id 는 SET NULL 이라 병원이 보유한 진료 기록 자체는 남는다.
 * 의무기록은 의료법에 따라 병원이 보존할 의무가 있고, 앱 탈퇴가 그 의무를
 * 없애지는 못한다.
 */
router.delete("/auth/me", requireMobileAuth, async (req, res) => {
  const user = requireAppUser(req);
  const r = await deleteAppAccount(user.sub);
  if (r === "not_found") {
    res.status(404).json({ error: "user not found", code: "not_found" });
    return;
  }
  if (r === "not_app_account") {
    res.status(409).json({
      error: "이 계정은 앱에서 탈퇴할 수 없습니다. 관리자에게 문의해 주세요.",
      code: "not_app_account",
    });
    return;
  }
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ *
 * Children                                                            *
 * ------------------------------------------------------------------ */

/**
 * 환자의 생년월일을 날짜만 남긴다.
 *
 * patient.encrypted_date_of_birth 에는 "2015-03-12" 로 들어간 것도 있고
 * "2015-03-12T00:00:00.000Z" 로 들어간 것도 있다(의사 화면도 표시할 때
 * split("T") 로 자른다). 그대로 비교하면 시각이 붙은 환자는 아이와 절대
 * 맞지 않아, 생년월일이 같은데도 연동이 거부됐다.
 */
function dateOnly(v: string): string {
  return v.slice(0, 10);
}

function serializeDateOnly(d: Date): string {
  // YYYY-MM-DD, UTC-safe for DATE columns.
  return d.toISOString().slice(0, 10);
}

router.get("/children", requireMobileAuth, async (req, res) => {
  const user = requireAppUser(req);

  // ── App-source: parent_child_link rows the user owns ──────────────
  const appChildren = await prisma.parent_child_link.findMany({
    where: { user_id: user.sub },
    orderBy: { created_at: "asc" },
    include: {
      child_hospital_link: {
        include: {
          hospital: { select: { id: true, name: true, name_ko: true, code: true } },
          patient: {
            select: {
              id: true,
              encrypted_registration_number: true,
            },
          },
        },
      },
    },
  });

  // ── Web-source: user_patient rows from myopiamanage.org ─────────────
  // We deliberately filter to user_patient ONLY (the regular_user
  // "register child" flow). HCP-managed patients without a user_patient
  // link never reach the iOS app, even if the patient row exists.
  const webChildren = await prisma.user_patient.findMany({
    where: { user_id: user.sub },
    include: {
      patient: {
        include: {
          hospital: { select: { id: true, name: true, name_ko: true, code: true } },
        },
      },
    },
  });

  // Patient ids already represented by an app-source child — used to
  // dedupe so the same patient doesn't appear twice when a parent has
  // both an iOS parent_child_link and a web user_patient pointing at
  // the same patient row. App-source wins (richer metadata).
  const appPatientIds = new Set<string>(
    appChildren.flatMap((c) => c.child_hospital_link.map((l) => l.patient_id)),
  );

  // 본인 프로필은 아이 목록에 내지 않는다(처방전 화면이 /me/self 로 따로 읽는다).
  // 위의 중복 제거에는 넣어 둔다 - 빼면 본인 환자 기록이 "웹 아이"로 새어 나온다.
  const appResults = await Promise.all(
    appChildren.filter((c) => !c.is_self).map(async (c) => ({
      childId: c.id,
      source: "app" as const,
      nickname: c.nickname,
      // 1.0.x 앱 호환: 그 앱은 name 이 비면 '실제 이름 등록' 버튼을 띄우고 수정 저장을 막는다.
      // 실명은 더 이상 저장하지 않으므로 호칭을 대신 내려 준다. 스토어 앱이 모두 바뀌면 지운다.
      name: c.nickname,
      dateOfBirth: serializeDateOnly(c.date_of_birth),
      sex: c.sex,
      glassesColor: c.glasses_color,
      avatarBg: c.avatar_bg,
      linkedHospitals: await Promise.all(
        c.child_hospital_link.map(async (l) => ({
          hospitalId: l.hospital.id,
          hospitalName: hospitalDisplayName(l.hospital),
          hospitalCode: l.hospital.code,
          patientId: l.patient_id,
          registrationNumber: await decryptSymmetric(
            l.patient.encrypted_registration_number,
          ),
          linkedAt: l.linked_at.toISOString(),
          status: l.status,
        })),
      ),
    })),
  );

  const webResults = await Promise.all(
    webChildren
      // 생년월일·성별이 빈 환자(처방전으로만 등록, 아직 연결 전)는 앱이 아이로 다룰 수 없어 뺀다.
      .filter((up) => !appPatientIds.has(up.patient_id) && up.patient.encrypted_date_of_birth != null && up.patient.sex != null)
      .map(async (up) => {
        const p = up.patient;
        const [regNumber, dob] = await Promise.all([
          decryptSymmetric(p.encrypted_registration_number),
          decryptSymmetric(p.encrypted_date_of_birth!),
        ]);
        return {
          childId: p.id,                     // patient_id used as the public child id
          source: "web" as const,
          nickname: regNumber,               // web rows have no nickname; show MRN
          dateOfBirth: dob,                  // YYYY-MM-DD
          sex: p.sex,
          linkedHospitals: [
            {
              hospitalId: p.hospital.id,
              hospitalName: hospitalDisplayName(p.hospital),
              hospitalCode: p.hospital.code,
              patientId: p.id,
              registrationNumber: regNumber,
              linkedAt: p.created_at.toISOString(),
              status: "active" as const,
            },
          ],
        };
      }),
  );

  res.json([...appResults, ...webResults]);
});

// 아바타 안경·배경 색. 앱 팔레트(src/ui/ChildAvatar.tsx)의 키와 같아야 한다.
const GLASSES_COLOR = zod.enum(["blue", "pink", "green", "orange", "purple", "red"]);
const AVATAR_BG = zod.enum(["sky", "pink", "mint", "peach", "lavender", "lemon"]);

// 실명(name)은 받지 않는다. 옛 앱이 보내도 zod 가 모르는 키를 버린다.
const childCreateSchema = zod.object({
  nickname: zod.string().nonempty().max(80),
  dateOfBirth: zod.string().date(),
  sex: zod.nativeEnum(SexEnum),
  glassesColor: GLASSES_COLOR.optional(),
  avatarBg: AVATAR_BG.optional(),
});

router.post(
  "/children",
  requireMobileAuth,
  validateRequestBody(childCreateSchema),
  async (req, res) => {
    const user = requireAppUser(req);
    const data = req.body as zod.infer<typeof childCreateSchema>;
    const created = await prisma.parent_child_link.create({
      data: {
        user_id: user.sub,
        nickname: data.nickname,
        date_of_birth: new Date(data.dateOfBirth),
        sex: data.sex,
        glasses_color: data.glassesColor ?? null,
        avatar_bg: data.avatarBg ?? null,
      },
    });
    res.status(201).json({
      childId: created.id,
      nickname: created.nickname,
      // 1.0.x 앱 호환: 그 앱은 name 이 비면 '실제 이름 등록' 버튼을 띄우고 수정 저장을 막는다.
      // 실명은 더 이상 저장하지 않으므로 호칭을 대신 내려 준다. 스토어 앱이 모두 바뀌면 지운다.
      name: created.nickname,
      dateOfBirth: serializeDateOnly(created.date_of_birth),
      sex: created.sex,
      glassesColor: created.glasses_color,
      avatarBg: created.avatar_bg,
      linkedHospitals: [],
    });
  },
);

/* ---- 보호자 본인 --------------------------------------------------- *
 * 본인 안경처방전을 아이와 같은 길(병원 연동 QR, 직접 입력)로 담으려고  *
 * 숨은 프로필 하나를 둔다. 아이 목록에는 나오지 않는다.                 *
 * --------------------------------------------------------------------- */

const selfDTO = (s: { id: string; date_of_birth: Date; sex: string }) => ({
  childId: s.id,
  dateOfBirth: serializeDateOnly(s.date_of_birth),
  sex: s.sex,
});

/** GET /api/mobile/me/self — 본인 프로필. 없으면 null. */
router.get("/me/self", requireMobileAuth, async (req, res) => {
  const user = requireAppUser(req);
  const s = await prisma.parent_child_link.findFirst({ where: { user_id: user.sub, is_self: true } });
  res.json({ self: s ? selfDTO(s) : null });
});

const selfSchema = zod.object({
  dateOfBirth: zod.string().date(),
  sex: zod.nativeEnum(SexEnum),
});

/**
 * PUT /api/mobile/me/self — 본인 프로필을 만들거나 생년월일·성별을 고친다.
 * 병원에 이어진 뒤에는 고치지 않는다(409 mismatch) - 병원 기록과 어긋난다.
 */
router.put("/me/self", requireMobileAuth, validateRequestBody(selfSchema), async (req, res) => {
  const user = requireAppUser(req);
  const d = req.body as zod.infer<typeof selfSchema>;
  const find = () =>
    prisma.parent_child_link.findFirst({
      where: { user_id: user.sub, is_self: true },
      include: { _count: { select: { child_hospital_link: true } } },
    });
  let existing = await find();
  if (existing == null) {
    try {
      const created = await prisma.parent_child_link.create({
        data: { user_id: user.sub, nickname: "본인", is_self: true, date_of_birth: new Date(d.dateOfBirth), sex: d.sex },
      });
      return res.status(201).json(selfDTO(created));
    } catch (e) {
      // 두 번 눌러 동시에 만들면 하나만 남는다(부분 유니크). 남은 것으로 이어 간다.
      if (!(e instanceof PrismaClientKnownRequestError && e.code === "P2002")) throw e;
      existing = await find();
      if (existing == null) throw e;
    }
  }
  const same = serializeDateOnly(existing.date_of_birth) === d.dateOfBirth && existing.sex === d.sex;
  if (same) return res.json(selfDTO(existing));
  if (existing._count.child_hospital_link > 0) {
    return res.status(409).json({ error: "self is linked to a hospital", code: "mismatch" });
  }
  const updated = await prisma.parent_child_link.update({
    where: { id: existing.id },
    data: { date_of_birth: new Date(d.dateOfBirth), sex: d.sex },
  });
  res.json(selfDTO(updated));
});

const childPatchSchema = zod
  .object({
    nickname: zod.string().nonempty().max(80).optional(),
    dateOfBirth: zod.string().date().optional(),
    sex: zod.nativeEnum(SexEnum).optional(),
    glassesColor: GLASSES_COLOR.optional(),
    avatarBg: AVATAR_BG.optional(),
  })
  .refine((v) => Object.keys(v).length > 0, {
    message: "at least one field is required",
  });

router.patch(
  "/children/:childId",
  requireMobileAuth,
  validateRequestBody(childPatchSchema),
  async (req, res) => {
    const user = requireAppUser(req);
    // Looking through findOwnedChild lets us distinguish the two
    // failure modes ("doesn't exist" vs "exists but is web-source so
    // not editable here").
    const owned = await findOwnedChild(String(req.params.childId), user.sub);
    if (owned == null) {
      res.status(404).json({ error: "child not found", code: "not_found" });
      return;
    }
    if (owned.source === "web") {
      res.status(400).json({
        error: "web-source children cannot be edited from the iOS app",
        code: "validation_error",
      });
      return;
    }
    const child = owned.appLink;
    const data = req.body as zod.infer<typeof childPatchSchema>;
    const updated = await prisma.parent_child_link.update({
      where: { id: child.id },
      data: {
        nickname: data.nickname,
        date_of_birth: data.dateOfBirth ? new Date(data.dateOfBirth) : undefined,
        sex: data.sex,
        glasses_color: data.glassesColor,
        avatar_bg: data.avatarBg,
      },
    });
    res.json({
      childId: updated.id,
      nickname: updated.nickname,
      // 1.0.x 앱 호환: 그 앱은 name 이 비면 '실제 이름 등록' 버튼을 띄우고 수정 저장을 막는다.
      // 실명은 더 이상 저장하지 않으므로 호칭을 대신 내려 준다. 스토어 앱이 모두 바뀌면 지운다.
      name: updated.nickname,
      dateOfBirth: serializeDateOnly(updated.date_of_birth),
      sex: updated.sex,
      glassesColor: updated.glasses_color,
      avatarBg: updated.avatar_bg,
    });
  },
);

/**
 * DELETE /children/:childId
 *
 * IMPORTANT: This NEVER touches the underlying patient record, its
 * measurements, or any HCP-managed clinical data. Behavior depends on
 * the source of the child:
 *
 *   - app-source: deletes the parent_child_link (and its
 *     child_hospital_link rows via cascade), and removes the matching
 *     user_patient mirror rows the iOS fan-out put there so the
 *     patient also disappears from myopiamanage.org's regular_user
 *     list. The patient row itself stays.
 *
 *   - web-source: only the user_patient row for this user+patient is
 *     removed (i.e. the same effect as the web "unlink child" button).
 *     The patient row stays.
 */
router.delete("/children/:childId", requireMobileAuth, async (req, res) => {
  const user = requireAppUser(req);
  const child = await findOwnedChild(String(req.params.childId), user.sub);
  if (child == null) {
    res.status(404).json({ error: "child not found", code: "not_found" });
    return;
  }

  if (child.source === "web") {
    await prisma.user_patient.deleteMany({
      where: { user_id: user.sub, patient_id: child.patientId },
    });
    res.json({ ok: true });
    return;
  }

  // app-source: collect linked patient_ids before cascade so we can
  // also clean up the user_patient mirrors.
  const links = await prisma.child_hospital_link.findMany({
    where: { parent_child_link_id: child.childId },
    select: { patient_id: true },
  });
  await prisma.$transaction(async (tx) => {
    await tx.parent_child_link.delete({ where: { id: child.childId } });
    if (links.length > 0) {
      await tx.user_patient.deleteMany({
        where: {
          user_id: user.sub,
          patient_id: { in: links.map((l) => l.patient_id) },
        },
      });
    }
  });
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ *
 * Hospitals + hospital-links                                          *
 * ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ *
 * 부모가 직접 남기는 기록                                              *
 *                                                                    *
 * 병원 측정은 patient 에 매달려 있어 연동 없이는 아무것도 남길 수 없다.
 * 연동은 병원 참여에 달려 있어 사용자가 통제할 수 없으므로, 여기서는
 * 아이(parent_child_link)에 직접 붙인다. 병원 기록과 섞지 않는다 -
 * 출처가 다르면 신뢰도도 다르고, 나중에 연동됐을 때 어느 쪽이 병원
 * 것인지 구분할 수 있어야 한다.
 * ------------------------------------------------------------------ */

/** 안축장은 성인도 24mm 안팎이다. 범위를 벗어난 값은 오타로 본다. */
/**
 * 눈 길이(mm). 사람 눈은 이 범위를 벗어나지 않는다.
 *
 * 왜 거절했는지 말해 준다. 공용 validateRequestBody 는 어느 칸이 문제든
 * "wrong arguments" 하나만 내는데, 그러면 화면은 "저장하지 못했습니다"
 * 밖에 못 띄우고 사용자는 같은 값을 다시 누른다. 24.35 를 2435 로
 * 적거나 단위를 착각하는 일이 흔한 칸이라 더 그렇다.
 */
const axialField = zod
  .number()
  .min(15, { message: "안축장은 15~35mm 사이여야 합니다." })
  .max(35, { message: "안축장은 15~35mm 사이여야 합니다." })
  .nullable()
  .optional();
/** 처방 도수. 소아 근시에서 이 범위를 벗어나는 일은 없다. */
const dioptreField = zod
  .number()
  .min(-30, { message: "도수는 -30~+30D 사이여야 합니다." })
  .max(30, { message: "도수는 -30~+30D 사이여야 합니다." })
  .nullable()
  .optional();

const childRecordSchema = zod.object({
  recordedOn: zod.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  axialOd: axialField,
  axialOs: axialField,
  sphOd: dioptreField,
  sphOs: dioptreField,
  cylOd: dioptreField,
  cylOs: dioptreField,
  memo: zod.string().max(500).nullable().optional(),
});

/**
 * 기록 칸 검증. 어느 칸이 왜 틀렸는지 그대로 전한다.
 *
 * 공용 validateRequestBody 를 쓰지 않는 이유는 그쪽이 사연을 지우기
 * 때문이다. 여기는 사람이 손으로 옮겨 적는 칸이라, 틀렸다는 말보다
 * 어떻게 틀렸는지가 훨씬 쓸모 있다.
 */
const validateWith = (schema: zod.ZodTypeAny) => (
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
): void => {
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    res.status(400).json({
      error: first?.message ?? "입력값을 확인해 주세요.",
      code: "validation_error",
      field: first?.path.join("."),
    });
    return;
  }
  req.body = parsed.data;
  next();
};
const validateChildRecord = validateWith(childRecordSchema);


const recordDTO = (r: {
  id: string;
  recorded_on: Date;
  axial_od: number | null;
  axial_os: number | null;
  sph_od: number | null;
  sph_os: number | null;
  cyl_od: number | null;
  cyl_os: number | null;
  memo: string | null;
}) => ({
  id: r.id,
  recordedOn: serializeDateOnly(r.recorded_on),
  axialOd: r.axial_od,
  axialOs: r.axial_os,
  sphOd: r.sph_od,
  sphOs: r.sph_os,
  cylOd: r.cyl_od,
  cylOs: r.cyl_os,
  memo: r.memo,
});

/** GET /api/mobile/children/:childId/records */
router.get("/children/:childId/records", requireMobileAuth, async (req, res) => {
  const user = requireAppUser(req);
  const child = await loadOwnedChild(user.sub, String(req.params.childId));
  if (child == null) {
    res.status(404).json({ error: "child not found", code: "not_found" });
    return;
  }
  const rows = await prisma.child_record.findMany({
    where: { parent_child_link_id: child.id },
    orderBy: { recorded_on: "desc" },
    take: 200,
  });
  res.json({ records: rows.map(recordDTO) });
});

/** POST /api/mobile/children/:childId/records */
router.post(
  "/children/:childId/records",
  requireMobileAuth,
  validateChildRecord,
  async (req, res) => {
    const user = requireAppUser(req);
    const child = await loadOwnedChild(user.sub, String(req.params.childId));
    if (child == null) {
      res.status(404).json({ error: "child not found", code: "not_found" });
      return;
    }
    const d = req.body as zod.infer<typeof childRecordSchema>;
    // 값이 하나도 없는 기록은 만들지 않는다. 날짜만 남은 줄은 목록에서
    // 무엇을 뜻하는지 알 수 없다.
    const hasValue = [d.axialOd, d.axialOs, d.sphOd, d.sphOs, d.cylOd, d.cylOs].some(
      (v) => v != null,
    );
    if (!hasValue) {
      res
        .status(400)
        .json({ error: "값을 하나 이상 입력해 주세요.", code: "validation_error" });
      return;
    }
    const row = await prisma.child_record.create({
      data: {
        parent_child_link_id: child.id,
        recorded_on: new Date(d.recordedOn),
        axial_od: d.axialOd ?? null,
        axial_os: d.axialOs ?? null,
        sph_od: d.sphOd ?? null,
        sph_os: d.sphOs ?? null,
        cyl_od: d.cylOd ?? null,
        cyl_os: d.cylOs ?? null,
        memo: d.memo ?? null,
      },
    });
    res.status(201).json(recordDTO(row));
  },
);

/**
 * PUT /api/mobile/children/:childId/records/:recordId
 *
 * 적어 둔 값을 고친다. 옮겨 적는 일이라 오타가 나고, 날짜를 잘못 고르는
 * 일도 흔하다. 고칠 길이 없으면 지우고 다시 적어야 하는데, 지우는 것은
 * 되돌릴 수 없어 사람들은 대신 틀린 줄을 그냥 둔다 - 그러면 차트가
 * 틀린 채로 남는다.
 *
 * 새로 만들 때와 같은 규칙을 그대로 쓴다. 값이 하나도 없는 줄은 여기서도
 * 만들 수 없다 - 고쳐서 빈 줄이 되는 길을 열어 두면 결국 같은 자리에
 * 날짜만 남은 줄이 생긴다.
 */
router.put(
  "/children/:childId/records/:recordId",
  requireMobileAuth,
  validateChildRecord,
  async (req, res) => {
    const user = requireAppUser(req);
    const child = await loadOwnedChild(user.sub, String(req.params.childId));
    if (child == null) {
      res.status(404).json({ error: "child not found", code: "not_found" });
      return;
    }
    const d = req.body as zod.infer<typeof childRecordSchema>;
    const hasValue = [d.axialOd, d.axialOs, d.sphOd, d.sphOs, d.cylOd, d.cylOs].some(
      (v) => v != null,
    );
    if (!hasValue) {
      res
        .status(400)
        .json({ error: "값을 하나 이상 입력해 주세요.", code: "validation_error" });
      return;
    }
    // 아이까지 조건에 넣는다. id 만으로 고치면 남의 기록을 고칠 수 있다.
    const { count } = await prisma.child_record.updateMany({
      where: { id: String(req.params.recordId), parent_child_link_id: child.id },
      data: {
        recorded_on: new Date(d.recordedOn),
        axial_od: d.axialOd ?? null,
        axial_os: d.axialOs ?? null,
        sph_od: d.sphOd ?? null,
        sph_os: d.sphOs ?? null,
        cyl_od: d.cylOd ?? null,
        cyl_os: d.cylOs ?? null,
        memo: d.memo ?? null,
      },
    });
    if (count === 0) {
      res.status(404).json({ error: "record not found", code: "not_found" });
      return;
    }
    const row = await prisma.child_record.findUniqueOrThrow({
      where: { id: String(req.params.recordId) },
    });
    res.json(recordDTO(row));
  },
);

/** DELETE /api/mobile/children/:childId/records/:recordId */
router.delete(
  "/children/:childId/records/:recordId",
  requireMobileAuth,
  async (req, res) => {
    const user = requireAppUser(req);
    const child = await loadOwnedChild(user.sub, String(req.params.childId));
    if (child == null) {
      res.status(404).json({ error: "child not found", code: "not_found" });
      return;
    }
    // 아이까지 조건에 넣는다. id 만으로 지우면 남의 기록을 지울 수 있다.
    const { count } = await prisma.child_record.deleteMany({
      where: { id: String(req.params.recordId), parent_child_link_id: child.id },
    });
    if (count === 0) {
      res.status(404).json({ error: "record not found", code: "not_found" });
      return;
    }
    res.json({ ok: true });
  },
);

/**
 * 처방전 사진 읽기. 사진은 메모리에서만 다루고 저장하지 않는다 - 아이
 * 이름·병원·주민번호 앞자리가 찍혀 있기 쉬운 사진이다.
 */
const ocrUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => cb(null, /^image\/(jpeg|png|webp|heic)$/.test(file.mimetype)),
});

const OCR_MODEL = process.env.OCR_MODEL || "gemini-3.1-flash-lite";
const OCR_PROMPT = `이 사진은 한국 안과·안경원의 안경 처방전입니다. 아래 값을 읽어 JSON 으로만 답하세요.
- prescribedOn: 처방일(YYYY-MM-DD). 없으면 null
- sphOd/cylOd/axisOd: 오른쪽 눈(R, OD, 우) 구면(SPH, S)·원주(CYL, C)·축(AXIS, AX, A)
- sphOs/cylOs/axisOs: 왼쪽 눈(L, OS, 좌) 같은 값
도수는 부호를 포함한 숫자(예: -2.25). 축은 0~180 정수. 읽을 수 없거나 칸이 비어 있으면 null.
처방전이 아니면 모든 값을 null 로 두세요. 추측하지 마세요.`;

const num = { type: "NUMBER", nullable: true };
const OCR_SCHEMA = {
  type: "OBJECT",
  properties: {
    prescribedOn: { type: "STRING", nullable: true },
    sphOd: num, cylOd: num, axisOd: { type: "INTEGER", nullable: true },
    sphOs: num, cylOs: num, axisOs: { type: "INTEGER", nullable: true },
  },
};

/** 모델이 낸 값을 저장 규칙과 같은 범위로 거른다. 범위 밖이면 버린다 -
 *  잘못 읽은 값을 칸에 채워 두면 보호자가 그대로 저장하기 쉽다. */
function cleanOcr(raw: Record<string, unknown>) {
  const dio = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 30 ? Math.round(v * 4) / 4 : null;
  const axis = (v: unknown) =>
    typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 180 ? v : null;
  const date = (v: unknown) =>
    typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
  return {
    prescribedOn: date(raw.prescribedOn),
    sphOd: dio(raw.sphOd),
    sphOs: dio(raw.sphOs),
    cylOd: dio(raw.cylOd),
    cylOs: dio(raw.cylOs),
    axisOd: axis(raw.axisOd),
    axisOs: axis(raw.axisOs),
  };
}

/**
 * POST /api/mobile/children/:childId/prescriptions/ocr  (multipart, field "image")
 *
 * 처방전 사진에서 도수를 읽어 돌려준다. 저장하지 않는다 - 화면이 칸을 미리
 * 채우고, 보호자가 확인한 뒤 평소처럼 저장한다. 의료 수치라 읽은 값을 확인
 * 없이 쌓지 않는다.
 *
 * 하루 사용량은 챗봇과 같은 장부를 쓰되 키를 나눈다. 전체 한도를 함께
 * 쓰는 것이 비용 상한으로는 맞다.
 */
router.post(
  "/children/:childId/prescriptions/ocr",
  requireMobileAuth,
  (req, res, next) =>
    ocrUpload.single("image")(req, res, (err: unknown) => {
      if (err) {
        res.status(400).json({
          error:
            err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE"
              ? "사진이 너무 커요. 10MB 이하로 올려 주세요."
              : "사진을 읽지 못했어요.",
          code: "validation_error",
        });
        return;
      }
      next();
    }),
  async (req, res) => {
    const user = requireAppUser(req);
    const child = await loadOwnedChild(user.sub, String(req.params.childId));
    if (child == null) {
      res.status(404).json({ error: "child not found", code: "not_found" });
      return;
    }
    if (!req.file) {
      res.status(400).json({ error: "사진을 골라 주세요.", code: "validation_error" });
      return;
    }
    if (!GEMINI_API_KEY) {
      res.status(503).json({ error: "지금은 사진 읽기를 쓸 수 없어요.", code: "unavailable" });
      return;
    }
    const usage = checkAndCountUsage(kstToday(), `ocr:${user.sub}`, "user");
    if (usage !== "ok") {
      res.status(429).json({ error: "오늘은 더 읽을 수 없어요. 직접 입력해 주세요.", code: "rate_limited" });
      return;
    }
    const { data, httpCode } = await geminiHttp(OCR_MODEL, "generateContent", {
      contents: [
        {
          parts: [
            { text: OCR_PROMPT },
            { inline_data: { mime_type: req.file.mimetype, data: req.file.buffer.toString("base64") } },
          ],
        },
      ],
      generationConfig: {
        temperature: 0,
        responseMimeType: "application/json",
        responseSchema: OCR_SCHEMA,
      },
    });
    const text: unknown = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = typeof text === "string" ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (httpCode !== 200 || parsed == null || typeof parsed !== "object") {
      console.error("prescription ocr failed", httpCode, JSON.stringify(data)?.slice(0, 300));
      res.status(502).json({ error: "사진을 읽지 못했어요. 직접 입력해 주세요.", code: "ocr_failed" });
      return;
    }
    res.json(cleanOcr(parsed));
  },
);

/** 안경(렌즈) 종류. 호야·에실로 연동이 붙으면 그쪽 코드와 맞춘다. */
const LENS_TYPES = ["miyosmart", "stellest", "myovision", "single_vision", "other"] as const;
const axisField = zod
  .number()
  .int({ message: "축은 0~180 사이 정수여야 합니다." })
  .min(0, { message: "축은 0~180 사이 정수여야 합니다." })
  .max(180, { message: "축은 0~180 사이 정수여야 합니다." })
  .nullable()
  .optional();
const prescriptionSchema = zod.object({
  prescribedOn: zod.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  sphOd: dioptreField,
  sphOs: dioptreField,
  cylOd: dioptreField,
  cylOs: dioptreField,
  axisOd: axisField,
  axisOs: axisField,
  lensType: zod.enum(LENS_TYPES, { message: "안경 종류를 골라 주세요." }),
  memo: zod.string().max(500).nullable().optional(),
});
const validatePrescription = validateWith(prescriptionSchema);
type PrescriptionBody = zod.infer<typeof prescriptionSchema>;

const prescriptionData = (d: PrescriptionBody) => ({
  prescribed_on: new Date(d.prescribedOn),
  sph_od: d.sphOd ?? null,
  sph_os: d.sphOs ?? null,
  cyl_od: d.cylOd ?? null,
  cyl_os: d.cylOs ?? null,
  axis_od: d.axisOd ?? null,
  axis_os: d.axisOs ?? null,
  lens_type: d.lensType,
  memo: d.memo ?? null,
});

const prescriptionDTO = (r: {
  id: string;
  prescribed_on: Date;
  sph_od: number | null;
  sph_os: number | null;
  cyl_od: number | null;
  cyl_os: number | null;
  axis_od: number | null;
  axis_os: number | null;
  lens_type: string;
  source: string;
  memo: string | null;
}) => ({
  id: r.id,
  prescribedOn: serializeDateOnly(r.prescribed_on),
  sphOd: r.sph_od,
  sphOs: r.sph_os,
  cylOd: r.cyl_od,
  cylOs: r.cyl_os,
  axisOd: r.axis_od,
  axisOs: r.axis_os,
  lensType: r.lens_type,
  source: r.source,
  memo: r.memo,
});

/** GET /api/mobile/children/:childId/prescriptions */
router.get("/children/:childId/prescriptions", requireMobileAuth, async (req, res) => {
  const user = requireAppUser(req);
  const child = await loadOwnedChild(user.sub, String(req.params.childId));
  if (child == null) {
    res.status(404).json({ error: "child not found", code: "not_found" });
    return;
  }
  const rows = await prisma.child_prescription.findMany({
    where: { parent_child_link_id: child.id },
    orderBy: { prescribed_on: "desc" },
    take: 200,
  });
  res.json({ prescriptions: rows.map(prescriptionDTO) });
});

/**
 * POST /api/mobile/children/:childId/prescriptions
 *
 * 도수 칸은 비워도 된다 - 처방전이 없어도 "스텔리스트를 쓰기 시작했다"는
 * 것만으로 쌓을 가치가 있다. 안경 종류는 꼭 받는다.
 */
router.post(
  "/children/:childId/prescriptions",
  requireMobileAuth,
  validatePrescription,
  async (req, res) => {
    const user = requireAppUser(req);
    const child = await loadOwnedChild(user.sub, String(req.params.childId));
    if (child == null) {
      res.status(404).json({ error: "child not found", code: "not_found" });
      return;
    }
    const row = await prisma.child_prescription.create({
      data: { parent_child_link_id: child.id, ...prescriptionData(req.body as PrescriptionBody) },
    });
    res.status(201).json(prescriptionDTO(row));
  },
);

/** PUT /api/mobile/children/:childId/prescriptions/:prescriptionId */
router.put(
  "/children/:childId/prescriptions/:prescriptionId",
  requireMobileAuth,
  validatePrescription,
  async (req, res) => {
    const user = requireAppUser(req);
    const child = await loadOwnedChild(user.sub, String(req.params.childId));
    if (child == null) {
      res.status(404).json({ error: "child not found", code: "not_found" });
      return;
    }
    // 아이까지 조건에 넣는다. id 만으로 고치면 남의 기록을 고칠 수 있다.
    const { count } = await prisma.child_prescription.updateMany({
      where: { id: String(req.params.prescriptionId), parent_child_link_id: child.id },
      data: prescriptionData(req.body as PrescriptionBody),
    });
    if (count === 0) {
      res.status(404).json({ error: "prescription not found", code: "not_found" });
      return;
    }
    const row = await prisma.child_prescription.findUniqueOrThrow({
      where: { id: String(req.params.prescriptionId) },
    });
    res.json(prescriptionDTO(row));
  },
);

/** DELETE /api/mobile/children/:childId/prescriptions/:prescriptionId */
router.delete(
  "/children/:childId/prescriptions/:prescriptionId",
  requireMobileAuth,
  async (req, res) => {
    const user = requireAppUser(req);
    const child = await loadOwnedChild(user.sub, String(req.params.childId));
    if (child == null) {
      res.status(404).json({ error: "child not found", code: "not_found" });
      return;
    }
    const { count } = await prisma.child_prescription.deleteMany({
      where: { id: String(req.params.prescriptionId), parent_child_link_id: child.id },
    });
    if (count === 0) {
      res.status(404).json({ error: "prescription not found", code: "not_found" });
      return;
    }
    res.json({ ok: true });
  },
);

/**
 * GET /api/mobile/treatment-options
 *
 * 보호자가 고를 수 있는 치료. 병원 차트와 같은 목록(treatment)을 쓴다.
 * "None" 은 뺀다 - 보호자에게는 기록하지 않으면 그만인 항목이다.
 */
router.get("/treatment-options", requireMobileAuth, async (_req, res) => {
  const rows = await prisma.treatment.findMany({
    where: { name: { not: "None" } },
    orderBy: { name: "asc" },
    select: { id: true, name: true },
  });
  res.json({ options: rows });
});

const ymdField = zod.string().regex(/^\d{4}-\d{2}-\d{2}$/, { message: "날짜를 확인해 주세요." });
const childTreatmentSchema = zod
  .object({
    treatmentId: zod.string().uuid({ message: "치료를 골라 주세요." }),
    startDate: ymdField,
    endDate: ymdField.nullable().optional(),
  })
  .refine((d) => d.endDate == null || d.endDate >= d.startDate, {
    message: "끝난 날이 시작한 날보다 앞설 수 없습니다.",
    path: ["endDate"],
  });
const validateChildTreatment = validateWith(childTreatmentSchema);
type ChildTreatmentBody = zod.infer<typeof childTreatmentSchema>;

const childTreatmentData = (d: ChildTreatmentBody) => ({
  treatment_id: d.treatmentId,
  start_date: new Date(d.startDate),
  end_date: d.endDate ? new Date(d.endDate) : null,
});

const childTreatmentDTO = (r: {
  id: string;
  treatment_id: string;
  start_date: Date;
  end_date: Date | null;
  treatment: { name: string };
}) => ({
  id: r.id,
  treatmentId: r.treatment_id,
  name: r.treatment.name,
  startDate: serializeDateOnly(r.start_date),
  endDate: r.end_date ? serializeDateOnly(r.end_date) : null,
});

/** 목록에 없는 치료 id 면 FK 에서 500 이 나기 전에 400 으로 돌려보낸다. */
async function treatmentExists(id: string): Promise<boolean> {
  return (await prisma.treatment.count({ where: { id } })) > 0;
}

/**
 * GET /api/mobile/children/:childId/treatment-records
 *
 * 보호자가 적은 치료. 병원이 넣은 치료는 /children/:childId/treatments 에
 * 따로 있다 - 그쪽 응답 모양을 바꾸지 않으려고 경로를 나눈다.
 */
router.get("/children/:childId/treatment-records", requireMobileAuth, async (req, res) => {
  const user = requireAppUser(req);
  const child = await loadOwnedChild(user.sub, String(req.params.childId));
  if (child == null) {
    res.status(404).json({ error: "child not found", code: "not_found" });
    return;
  }
  const rows = await prisma.child_treatment.findMany({
    where: { parent_child_link_id: child.id },
    include: { treatment: { select: { name: true } } },
    orderBy: { start_date: "desc" },
  });
  res.json({ treatments: rows.map(childTreatmentDTO) });
});

/** POST /api/mobile/children/:childId/treatment-records */
router.post(
  "/children/:childId/treatment-records",
  requireMobileAuth,
  validateChildTreatment,
  async (req, res) => {
    const user = requireAppUser(req);
    const child = await loadOwnedChild(user.sub, String(req.params.childId));
    if (child == null) {
      res.status(404).json({ error: "child not found", code: "not_found" });
      return;
    }
    const d = req.body as ChildTreatmentBody;
    if (!(await treatmentExists(d.treatmentId))) {
      res.status(400).json({ error: "치료를 골라 주세요.", code: "validation_error" });
      return;
    }
    const row = await prisma.child_treatment.create({
      data: { parent_child_link_id: child.id, ...childTreatmentData(d) },
      include: { treatment: { select: { name: true } } },
    });
    res.status(201).json(childTreatmentDTO(row));
  },
);

/** PUT /api/mobile/children/:childId/treatment-records/:treatmentRecordId */
router.put(
  "/children/:childId/treatment-records/:treatmentRecordId",
  requireMobileAuth,
  validateChildTreatment,
  async (req, res) => {
    const user = requireAppUser(req);
    const child = await loadOwnedChild(user.sub, String(req.params.childId));
    if (child == null) {
      res.status(404).json({ error: "child not found", code: "not_found" });
      return;
    }
    const d = req.body as ChildTreatmentBody;
    if (!(await treatmentExists(d.treatmentId))) {
      res.status(400).json({ error: "치료를 골라 주세요.", code: "validation_error" });
      return;
    }
    // 아이까지 조건에 넣는다. id 만으로 고치면 남의 기록을 고칠 수 있다.
    const { count } = await prisma.child_treatment.updateMany({
      where: { id: String(req.params.treatmentRecordId), parent_child_link_id: child.id },
      data: childTreatmentData(d),
    });
    if (count === 0) {
      res.status(404).json({ error: "treatment not found", code: "not_found" });
      return;
    }
    const row = await prisma.child_treatment.findUniqueOrThrow({
      where: { id: String(req.params.treatmentRecordId) },
      include: { treatment: { select: { name: true } } },
    });
    res.json(childTreatmentDTO(row));
  },
);

/** DELETE /api/mobile/children/:childId/treatment-records/:treatmentRecordId */
router.delete(
  "/children/:childId/treatment-records/:treatmentRecordId",
  requireMobileAuth,
  async (req, res) => {
    const user = requireAppUser(req);
    const child = await loadOwnedChild(user.sub, String(req.params.childId));
    if (child == null) {
      res.status(404).json({ error: "child not found", code: "not_found" });
      return;
    }
    const { count } = await prisma.child_treatment.deleteMany({
      where: { id: String(req.params.treatmentRecordId), parent_child_link_id: child.id },
    });
    if (count === 0) {
      res.status(404).json({ error: "treatment not found", code: "not_found" });
      return;
    }
    res.json({ ok: true });
  },
);

/* ------------------------------------------------------------------ *
 * 키·몸무게 (child_growth). 보호자가 적고, 앱이 2017 성장도표 위에 그린다.
 * 치료 기록(treatment-records)과 같은 모양이다.
 * ------------------------------------------------------------------ */
/** 오늘(한국 날짜). 앱 사용자는 한국에 있어 서버 시간대와 무관하게 KST 로 자른다. */
const todayKst = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);

const childGrowthSchema = zod
  .object({
    // .date() 는 2026-02-30 같은 없는 날을 거른다. 정규식만 보면 new Date() 에서 500 이 난다.
    measuredOn: zod
      .string()
      .date("날짜를 확인해 주세요.")
      .refine((d) => d <= todayKst(), { message: "앞으로의 날짜는 적을 수 없어요." }),
    // 3~18세 범위에서 나올 수 있는 값보다 넉넉하게. 단위 실수(m, g)를 막는 정도.
    heightCm: zod.number().min(40).max(230).nullable().optional(),
    weightKg: zod.number().min(2).max(250).nullable().optional(),
  })
  .refine((d) => d.heightCm != null || d.weightKg != null, {
    message: "키나 몸무게 중 하나는 적어 주세요.",
    path: ["heightCm"],
  });
const validateChildGrowth = validateWith(childGrowthSchema);
type ChildGrowthBody = zod.infer<typeof childGrowthSchema>;

const childGrowthData = (d: ChildGrowthBody) => ({
  measured_on: new Date(d.measuredOn),
  height_cm: d.heightCm ?? null,
  weight_kg: d.weightKg ?? null,
});

/** 생일 이전 기록은 성장곡선에 찍을 수 없어 조용히 사라진다. 저장 전에 막는다. */
const growthBeforeBirth = (d: ChildGrowthBody, birth: Date) =>
  d.measuredOn < serializeDateOnly(birth);

const childGrowthDTO = (r: {
  id: string;
  measured_on: Date;
  height_cm: number | null;
  weight_kg: number | null;
}) => ({
  id: r.id,
  measuredOn: serializeDateOnly(r.measured_on),
  heightCm: r.height_cm,
  weightKg: r.weight_kg,
});

/** GET /api/mobile/children/:childId/growth-records — 오래된 것부터(그래프 순서). */
router.get("/children/:childId/growth-records", requireMobileAuth, async (req, res) => {
  const user = requireAppUser(req);
  const child = await loadOwnedChild(user.sub, String(req.params.childId));
  if (child == null) {
    res.status(404).json({ error: "child not found", code: "not_found" });
    return;
  }
  const rows = await prisma.child_growth.findMany({
    where: { parent_child_link_id: child.id },
    orderBy: { measured_on: "asc" },
  });
  res.json({ records: rows.map(childGrowthDTO) });
});

/** POST /api/mobile/children/:childId/growth-records */
router.post(
  "/children/:childId/growth-records",
  requireMobileAuth,
  validateChildGrowth,
  async (req, res) => {
    const user = requireAppUser(req);
    const child = await loadOwnedChild(user.sub, String(req.params.childId));
    if (child == null) {
      res.status(404).json({ error: "child not found", code: "not_found" });
      return;
    }
    if (growthBeforeBirth(req.body as ChildGrowthBody, child.date_of_birth)) {
      res.status(400).json({ error: "태어난 날보다 앞선 날짜예요.", code: "validation_error" });
      return;
    }
    const row = await prisma.child_growth.create({
      data: { parent_child_link_id: child.id, ...childGrowthData(req.body as ChildGrowthBody) },
    });
    res.status(201).json(childGrowthDTO(row));
  },
);

/** PUT /api/mobile/children/:childId/growth-records/:growthRecordId */
router.put(
  "/children/:childId/growth-records/:growthRecordId",
  requireMobileAuth,
  validateChildGrowth,
  async (req, res) => {
    const user = requireAppUser(req);
    const child = await loadOwnedChild(user.sub, String(req.params.childId));
    if (child == null) {
      res.status(404).json({ error: "child not found", code: "not_found" });
      return;
    }
    if (growthBeforeBirth(req.body as ChildGrowthBody, child.date_of_birth)) {
      res.status(400).json({ error: "태어난 날보다 앞선 날짜예요.", code: "validation_error" });
      return;
    }
    // 아이까지 조건에 넣는다. id 만으로 고치면 남의 기록을 고칠 수 있다.
    const { count } = await prisma.child_growth.updateMany({
      where: { id: String(req.params.growthRecordId), parent_child_link_id: child.id },
      data: childGrowthData(req.body as ChildGrowthBody),
    });
    if (count === 0) {
      res.status(404).json({ error: "growth record not found", code: "not_found" });
      return;
    }
    const row = await prisma.child_growth.findUniqueOrThrow({
      where: { id: String(req.params.growthRecordId) },
    });
    res.json(childGrowthDTO(row));
  },
);

/** DELETE /api/mobile/children/:childId/growth-records/:growthRecordId */
router.delete(
  "/children/:childId/growth-records/:growthRecordId",
  requireMobileAuth,
  async (req, res) => {
    const user = requireAppUser(req);
    const child = await loadOwnedChild(user.sub, String(req.params.childId));
    if (child == null) {
      res.status(404).json({ error: "child not found", code: "not_found" });
      return;
    }
    const { count } = await prisma.child_growth.deleteMany({
      where: { id: String(req.params.growthRecordId), parent_child_link_id: child.id },
    });
    if (count === 0) {
      res.status(404).json({ error: "growth record not found", code: "not_found" });
      return;
    }
    res.json({ ok: true });
  },
);

/**
 * GET /api/mobile/children/:childId/progress
 *
 * 안축장이 또래 기준을 넘었는지 한 문장으로 답한다.
 *
 * 차트는 이미 있지만 부모가 그래프를 읽고 판단하기는 어렵다. 근시 관리에서
 * 부모가 알고 싶은 것은 곡선의 모양이 아니라 "지금 괜찮은가" 하나다.
 *
 * 병원 측정과 직접 적은 기록을 함께 본다. 연동이 없는 사람도 답을 받을 수
 * 있어야 하고, 값의 출처가 달라도 눈의 길이는 같은 눈의 길이다.
 */
router.get("/children/:childId/progress", requireMobileAuth, async (req, res) => {
  const user = requireAppUser(req);
  // myopiamanage 에서 등록한 아이(web)도 받는다. 예전에는 앱에서 만든
  // 아이만 찾아서, 웹으로 등록한 아이는 404 가 나고 진행·백분위 카드가
  // 통째로 빠졌다.
  const owned = await findOwnedChild(String(req.params.childId), user.sub);
  if (owned == null) {
    res.status(404).json({ error: "child not found", code: "not_found" });
    return;
  }
  let child: { id: string | null; date_of_birth: Date; sex: SexEnum };
  if (owned.source === "app") {
    child = { id: owned.appLink.id, date_of_birth: owned.appLink.date_of_birth, sex: owned.appLink.sex };
  } else {
    const p = await prisma.patient.findUnique({ where: { id: owned.patientId } });
    if (p == null) {
      res.status(404).json({ error: "child not found", code: "not_found" });
      return;
    }
    if (p.encrypted_date_of_birth == null || p.sex == null) {
      res.status(404).json({ error: "child has no date of birth", code: "not_found" });
      return;
    }
    const dob = dateOnly(await decryptSymmetric(p.encrypted_date_of_birth));
    child = { id: null, date_of_birth: new Date(dob), sex: p.sex };
  }

  const patientIds = (await linkedPatientIds(owned)).map((p) => p.patientId);
  const [hospital, own] = await Promise.all([
    patientIds.length > 0
      ? prisma.measurement.findMany({
          where: { patient_id: { in: patientIds } },
          orderBy: { date: "desc" },
          take: 20,
        })
      : Promise.resolve([]),
    child.id != null
      ? prisma.child_record.findMany({
          where: { parent_child_link_id: child.id },
          orderBy: { recorded_on: "desc" },
          take: 20,
        })
      : Promise.resolve([]),
  ]);

  // 두 출처를 한 줄로 세운다. 같은 날 둘 다 있으면 병원 값을 쓴다 -
  // 옮겨 적는 과정이 없어 오타가 끼어들 자리가 없다.
  type Point = { date: Date; od: number | null; os: number | null; fromHospital: boolean };
  const points: Point[] = [
    ...hospital.map((m) => ({
      date: m.date,
      od: m.od,
      os: m.os,
      fromHospital: true,
    })),
    ...own.map((r) => ({
      date: r.recorded_on,
      od: r.axial_od,
      os: r.axial_os,
      fromHospital: false,
    })),
  ]
    .filter((p) => p.od != null || p.os != null)
    .sort((a, b) => b.date.getTime() - a.date.getTime());

  if (points.length === 0) {
    res.json({
      status: "no_data",
      latest: null,
      perYear: null,
      threshold: null,
      percentileByEye: null,
    });
    return;
  }

  // 눈마다 따로, 그 눈의 마지막 측정값으로 또래 백분위를 낸다.
  // myopiamanage 의사 화면("우리 아이 안축장 백분위")과 같은 방식이다 -
  // 한 눈만 잰 날이 끼어 있어도 각 눈은 자기 마지막 값으로 비교한다.
  // 같은 날 병원 값과 직접 적은 값이 있으면 병원 값이 앞에 온다(위 정렬은
  // 안정 정렬이고 병원 값을 먼저 넣었다).
  const yearsAt = (d: Date) =>
    (d.getTime() - child.date_of_birth.getTime()) / (365.25 * 24 * 3600 * 1000);
  const eyePercentile = async (eye: "od" | "os") => {
    const p = points.find((x) => x[eye] != null);
    if (p == null) return null;
    const ageYears = yearsAt(p.date);
    if (!(ageYears > 0)) return null;
    const value = p[eye] as number;
    const r = await axialPercentile({ ageYears, sex: child.sex, axial: value });
    if (r == null) return null;
    return {
      ...r,
      value,
      date: serializeDateOnly(p.date),
      ageYears: Number(ageYears.toFixed(2)),
      fromHospital: p.fromHospital,
    };
  };
  const [pctOd, pctOs] = await Promise.all([eyePercentile("od"), eyePercentile("os")]);
  const percentileByEye =
    pctOd || pctOs ? { reference: "Asian", od: pctOd, os: pctOs } : null;

  const latest = points[0];
  const worse = (p: Point) => Math.max(p.od ?? 0, p.os ?? 0);

  // 또래 기준: 만 나이와 성별로 찾는다.
  const age = Math.floor(
    (latest.date.getTime() - child.date_of_birth.getTime()) / (365.25 * 24 * 3600 * 1000),
  );
  const threshold = await prisma.axial_length_threshold.findUnique({
    where: { age_sex: { age, sex: child.sex } },
  });

  // 또래 중 어디쯤인지. 숫자 하나만으로는 "괜찮은 건가"에 답이 안 된다.
  // 더 자란 쪽 눈을 쓴다 - 진행은 그쪽이 이끈다.
  const worseNow = Math.max(latest.od ?? 0, latest.os ?? 0);
  const percentile =
    worseNow > 0
      ? await axialPercentile({
          ageYears:
            (latest.date.getTime() - child.date_of_birth.getTime()) /
            (365.25 * 24 * 3600 * 1000),
          sex: child.sex,
          axial: worseNow,
        })
      : null;

  // 진행 속도는 1년 안팎으로 떨어진 두 점이 있어야 뜻이 있다. 한 달 간격
  // 두 점으로 연 환산하면 작은 오차가 열두 배로 부풀어 겁을 준다.
  const MIN_GAP_DAYS = 120;
  const earlier = points.find(
    (p) =>
      (latest.date.getTime() - p.date.getTime()) / 86400000 >= MIN_GAP_DAYS &&
      worse(p) > 0,
  );
  let perYear: number | null = null;
  if (earlier != null) {
    const years = (latest.date.getTime() - earlier.date.getTime()) / (365.25 * 86400000);
    // 눈마다 따로 재고 더 많이 자란 쪽을 쓴다. 좌우 최댓값끼리 빼면, 방문마다
    // 긴 눈이 바뀌었을 때 서로 다른 눈을 비교하게 된다.
    const deltas = (["od", "os"] as const)
      .map((eye) =>
        latest[eye] != null && earlier[eye] != null
          ? (latest[eye] as number) - (earlier[eye] as number)
          : null,
      )
      .filter((v): v is number => v != null);
    if (deltas.length > 0) {
      perYear = Number((Math.max(...deltas) / years).toFixed(2));
    }
  }

  // 기준 자료가 없으면 모른다고 답한다. ok 로 뭉뚱그리면 화면에는
  // "또래 기준 안에 있습니다" 가 뜨는데, 실제로는 비교조차 못 한 상태다.
  // 근시 관리 앱에서 거짓 안심은 진료를 미루게 만든다.
  const status =
    threshold == null
      ? "unknown"
      : worse(latest) > threshold.warn_max
        ? "over"
        : "ok";
  res.json({
    status,
    latest: {
      date: serializeDateOnly(latest.date),
      od: latest.od,
      os: latest.os,
      fromHospital: latest.fromHospital,
    },
    /// 연 환산 증가량(mm). 두 점이 충분히 떨어져 있을 때만 낸다.
    perYear,
    threshold: threshold?.warn_max ?? null,
    /// 또래 분포. 기준 자료를 못 찾으면 null - 모르는 것을 아는 척하지 않는다.
    /// (두 눈 중 긴 쪽 하나. 옛 앱이 읽는다.)
    percentile,
    /// 좌우안 각각의 마지막 측정값 기준 백분위.
    percentileByEye,
  });
});

/* ---- 매일 하는 치료 체크 --------------------------------------- */

// "outdoor" 는 몇 시간인지가 아니라 오늘 밖에 나갔는지다. 시간은
// child_activity_log 에 따로 남는다 — 체크에서 시간을 지어내면 의사
// 화면에 부모가 말한 적 없는 숫자가 뜬다.
const CARE_KINDS = ["atropine", "lens", "outdoor"] as const;
const careSchema = zod.object({
  kind: zod.enum(CARE_KINDS),
  doneOn: zod.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  done: zod.boolean(),
});
// 달력 한 장(최대 6주)보다 넓게 열어 두되, 한 번에 몇 년치를 긁지는 못하게.
const careRangeSchema = zod
  .object({ from: zod.string().date(), to: zod.string().date() })
  .refine((r) => r.from <= r.to, "from 이 to 보다 늦습니다.")
  .refine((r) => Date.parse(r.to) - Date.parse(r.from) <= 92 * 86400_000, "기간은 92일까지입니다.");

/**
 * GET /api/mobile/children/:childId/care?days=30
 * GET /api/mobile/children/:childId/care?from=2026-10-01&to=2026-10-31
 *
 * 최근 며칠치, 또는 from~to(달력 한 달)를 한 번에 준다. 날짜마다 물어보면
 * 달력 한 장에 서른 번을 부르게 된다.
 */
router.get("/children/:childId/care", requireMobileAuth, async (req, res) => {
  const user = requireAppUser(req);
  const child = await loadOwnedChild(user.sub, String(req.params.childId));
  if (child == null) {
    res.status(404).json({ error: "child not found", code: "not_found" });
    return;
  }
  const range = careRangeSchema.safeParse(req.query);
  let doneOn: { gte: Date; lte?: Date };
  if (range.success) {
    doneOn = { gte: new Date(range.data.from), lte: new Date(range.data.to) };
  } else if (req.query.from != null || req.query.to != null) {
    res.status(400).json({ error: "기간이 올바르지 않습니다.", code: "validation_error" });
    return;
  } else {
    const days = Math.min(Math.max(Number(req.query.days ?? 30) || 30, 1), 180);
    const from = new Date(todayKst());
    from.setUTCDate(from.getUTCDate() - days + 1);
    doneOn = { gte: from };
  }

  const rows = await prisma.child_care_log.findMany({
    where: { parent_child_link_id: child.id, done_on: doneOn },
    orderBy: { done_on: "desc" },
  });
  res.json({
    logs: rows.map((r) => ({ kind: r.kind, doneOn: serializeDateOnly(r.done_on) })),
  });
});

/**
 * PUT /api/mobile/children/:childId/care
 *
 * 켜고 끄는 동작이라 POST/DELETE 로 나누지 않는다. 체크박스 하나에
 * 엔드포인트가 둘이면 화면이 상태를 두 번 관리하게 된다.
 */
router.put(
  "/children/:childId/care",
  requireMobileAuth,
  validateRequestBody(careSchema),
  async (req, res) => {
    const user = requireAppUser(req);
    const child = await loadOwnedChild(user.sub, String(req.params.childId));
    if (child == null) {
      res.status(404).json({ error: "child not found", code: "not_found" });
      return;
    }
    const d = req.body as zod.infer<typeof careSchema>;
    const doneOn = new Date(d.doneOn);
    // 오지 않은 날은 체크할 수 없다. 달력을 넘기다 미래를 누르면 기록이
    // 실제와 어긋난다. 오늘은 한국 날짜로 - UTC 로 자르면 한국 아침 9시
    // 전에는 오늘 체크가 "아직 오지 않은 날"로 막힌다.
    if (d.doneOn > todayKst()) {
      res
        .status(400)
        .json({ error: "아직 오지 않은 날짜입니다.", code: "validation_error" });
      return;
    }

    if (d.done) {
      await prisma.child_care_log.upsert({
        where: {
          parent_child_link_id_kind_done_on: {
            parent_child_link_id: child.id,
            kind: d.kind,
            done_on: doneOn,
          },
        },
        create: { parent_child_link_id: child.id, kind: d.kind, done_on: doneOn },
        update: {},
      });
    } else {
      await prisma.child_care_log.deleteMany({
        where: { parent_child_link_id: child.id, kind: d.kind, done_on: doneOn },
      });
    }
    res.json({ ok: true });
  },
);

/* ---- 잊으면 안 되는 날 ------------------------------------------- */

const REMINDER_KINDS = ["appointment", "lens_replace"] as const;
const reminderSchema = zod.object({
  kind: zod.enum(REMINDER_KINDS),
  dueOn: zod.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  memo: zod.string().max(200).nullable().optional(),
});

const reminderDTO = (r: {
  id: string;
  kind: string;
  due_on: Date;
  memo: string | null;
  done_at: Date | null;
}) => ({
  id: r.id,
  kind: r.kind,
  dueOn: serializeDateOnly(r.due_on),
  memo: r.memo,
  done: r.done_at != null,
});

/** GET /api/mobile/children/:childId/reminders */
router.get("/children/:childId/reminders", requireMobileAuth, async (req, res) => {
  const user = requireAppUser(req);
  const child = await loadOwnedChild(user.sub, String(req.params.childId));
  if (child == null) {
    res.status(404).json({ error: "child not found", code: "not_found" });
    return;
  }
  const rows = await prisma.child_reminder.findMany({
    where: { parent_child_link_id: child.id },
    orderBy: { due_on: "asc" },
    take: 100,
  });
  res.json({ reminders: rows.map(reminderDTO) });
});

/** POST /api/mobile/children/:childId/reminders */
router.post(
  "/children/:childId/reminders",
  requireMobileAuth,
  validateRequestBody(reminderSchema),
  async (req, res) => {
    const user = requireAppUser(req);
    const child = await loadOwnedChild(user.sub, String(req.params.childId));
    if (child == null) {
      res.status(404).json({ error: "child not found", code: "not_found" });
      return;
    }
    const d = req.body as zod.infer<typeof reminderSchema>;
    const row = await prisma.child_reminder.create({
      data: {
        parent_child_link_id: child.id,
        kind: d.kind,
        due_on: new Date(d.dueOn),
        memo: d.memo ?? null,
      },
    });
    res.status(201).json(reminderDTO(row));
  },
);

/**
 * PATCH /api/mobile/children/:childId/reminders/:id — 완료 표시
 *
 * 지난 일정을 지우지 않고 완료로 남긴다. 언제 갔었는지가 그 자체로 기록이다.
 */
router.patch(
  "/children/:childId/reminders/:id",
  requireMobileAuth,
  validateRequestBody(zod.object({ done: zod.boolean() })),
  async (req, res) => {
    const user = requireAppUser(req);
    const child = await loadOwnedChild(user.sub, String(req.params.childId));
    if (child == null) {
      res.status(404).json({ error: "child not found", code: "not_found" });
      return;
    }
    const { count } = await prisma.child_reminder.updateMany({
      where: { id: String(req.params.id), parent_child_link_id: child.id },
      data: { done_at: (req.body as { done: boolean }).done ? new Date() : null },
    });
    if (count === 0) {
      res.status(404).json({ error: "reminder not found", code: "not_found" });
      return;
    }
    res.json({ ok: true });
  },
);

/** DELETE /api/mobile/children/:childId/reminders/:id */
router.delete(
  "/children/:childId/reminders/:id",
  requireMobileAuth,
  async (req, res) => {
    const user = requireAppUser(req);
    const child = await loadOwnedChild(user.sub, String(req.params.childId));
    if (child == null) {
      res.status(404).json({ error: "child not found", code: "not_found" });
      return;
    }
    const { count } = await prisma.child_reminder.deleteMany({
      where: { id: String(req.params.id), parent_child_link_id: child.id },
    });
    if (count === 0) {
      res.status(404).json({ error: "reminder not found", code: "not_found" });
      return;
    }
    res.json({ ok: true });
  },
);

router.get("/hospitals", async (_req, res) => {
  const hospitals = await prisma.hospital.findMany({
    include: { country: { select: { code: true } } },
  });
  hospitals.sort(compareHospitalNames);
  res.json(
    hospitals.map((h) => ({
      hospitalId: h.id,
      name: hospitalDisplayName(h),
      code: h.code,
      country: h.country.code,
    })),
  );
});

/* ------------------------------------------------------------------ *
 * Facility finder (기관 찾기)                                          *
 *                                                                    *
 * GET /api/mobile/hospitals/search — public. Returns a unified       *
 * `places` list the iOS "find a facility" map/list screen renders.   *
 *                                                                    *
 *   - type=clinic  → backed by the real partner `hospital` table     *
 *                    (isPartner=true). The current schema only has    *
 *                    name/code, so address/lat/lng/phone/rating are   *
 *                    null until those columns exist.                  *
 *   - type=optical → optical shops (안경원). No data source yet.       *
 *   - type=lasik   → refractive-surgery clinics. No data source yet.  *
 *                                                                    *
 * TODO: optical/lasik data sources are pending — a future additive    *
 * table (or an external Places API proxy) will populate them. For now *
 * they intentionally return an empty `places` array with the same     *
 * response shape so the client contract is stable.                    *
 * ------------------------------------------------------------------ */

type PlaceType = "clinic" | "optical" | "lasik";

type PlaceDTO = {
  id: string;
  name: string;
  type: PlaceType;
  address: string | null;
  lat: number | null;
  lng: number | null;
  distanceKm: number | null;
  phone: string | null;
  rating: number | null;
  isPartner: boolean;
};

/** Haversine great-circle distance in kilometres. */
function haversineKm(
  aLat: number,
  aLng: number,
  bLat: number,
  bLng: number,
): number {
  const R = 6371; // km
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(bLat - aLat);
  const dLng = toRad(bLng - aLng);
  const lat1 = toRad(aLat);
  const lat2 = toRad(bLat);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function parseOptionalFloat(v: unknown): number | null {
  if (typeof v !== "string" || v.trim() === "") return null;
  const n = Number.parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

router.get("/hospitals/search", async (req, res) => {
  const typeParam = String(req.query.type ?? "clinic");
  const type: PlaceType =
    typeParam === "optical" || typeParam === "lasik" ? typeParam : "clinic";
  const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
  const lat = parseOptionalFloat(req.query.lat);
  const lng = parseOptionalFloat(req.query.lng);
  const limit = Math.min(
    Math.max(
      Number.parseInt(String(req.query.limit ?? "20"), 10) || 20,
      1,
    ),
    50,
  );

  // optical / lasik have no data source yet — keep the contract stable.
  if (type !== "clinic") {
    res.json({ places: [] as PlaceDTO[] });
    return;
  }

  const hospitals = await prisma.hospital.findMany({
    where: q
      ? {
          OR: [
            { name: { contains: q, mode: "insensitive" } },
            { name_ko: { contains: q, mode: "insensitive" } },
          ],
        }
      : undefined,
  });
  hospitals.sort(compareHospitalNames);

  // Map real location/contact columns (nullable). `distanceKm` is computed
  // only when both the caller and the hospital have coordinates; hospitals
  // still lacking lat/lng return null distance and fall back to name order.
  let places: PlaceDTO[] = hospitals.map((h) => {
    const hLat: number | null = h.latitude ?? null;
    const hLng: number | null = h.longitude ?? null;
    const distanceKm =
      lat != null && lng != null && hLat != null && hLng != null
        ? haversineKm(lat, lng, hLat, hLng)
        : null;
    return {
      id: h.id,
      name: hospitalDisplayName(h),
      type: "clinic" as const,
      address: h.address ?? null,
      lat: hLat,
      lng: hLng,
      distanceKm,
      phone: h.phone ?? null,
      rating: null,
      isPartner: true,
    };
  });

  // Sort by distance ascending when we actually computed it; otherwise
  // leave the name-ordered list from the query intact.
  if (places.some((p) => p.distanceKm != null)) {
    places = places.sort(
      (a, b) => (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity),
    );
  }

  res.json({ places: places.slice(0, limit) });
});

const hospitalLinkSchema = zod.object({
  hospitalCode: zod.string().nonempty(),
  registrationNumber: zod.string().nonempty(),
  // 법정대리인 동의 - 아이의 민감정보(등록번호·생년월일·안축장 등)가 보호자에게
  // 열리는 바로 그 순간에 받는다. 앱의 연동·자녀 추가·초대 수락 화면이 모두
  // 동의를 받고 true 를 보낸다. 없으면 연동하지 않는다.
  guardianConsent: zod.literal(true),
});

router.post(
  "/children/:childId/hospital-links",
  requireMobileAuth,
  linkAttemptLimiter,
  validateRequestBody(hospitalLinkSchema),
  async (req, res) => {
    const user = requireAppUser(req);
    // 어디서 막혔는지 서로 다른 code 로 돌려준다. 전부 "no matching record"
    // 로 뭉뚱그리면, 병원에서 "정보는 다 맞는데 연동이 안 된다"는 말만
    // 돌아오고 서버 로그를 뒤지기 전에는 아무도 원인을 모른다.
    const child = await loadOwnedChild(user.sub, String(req.params.childId));
    if (child == null) {
      res
        .status(404)
        .json({ error: "child not linkable", code: "child_not_linkable" });
      return;
    }
    const body = req.body as zod.infer<typeof hospitalLinkSchema>;
    const hospital = await prisma.hospital.findUnique({
      where: { code: body.hospitalCode },
    });
    if (hospital == null) {
      res
        .status(404)
        .json({ error: "hospital not found", code: "hospital_not_found" });
      return;
    }

    // Find patient by (hospital_id, registration_number_hash).
    const regHash = hashRegistrationNumber(body.registrationNumber.trim());
    const patient = await prisma.patient.findUnique({
      where: {
        registration_number_hash_hospital_id: {
          registration_number_hash: regHash,
          hospital_id: hospital.id,
        },
      },
    });
    if (patient == null) {
      res.status(404).json({
        error: "registration number not found at this hospital",
        code: "registration_not_found",
      });
      return;
    }

    // Verify DOB + sex match what the parent entered for the child.
    // 처방전으로만 등록해 비어 있는 칸은 이 등록번호 경로로는 채우지 않는다 - 번호만
    // 알면 아무 아이나 붙일 수 있게 된다. 비어 있으면 맞춰 볼 수 없으니 불일치로 둔다.
    const patientDOB = await decryptOptional(patient.encrypted_date_of_birth);
    const childDOB = serializeDateOnly(child.date_of_birth);
    if (patientDOB == null || dateOnly(patientDOB) !== dateOnly(childDOB) || patient.sex !== child.sex) {
      res
        .status(404)
        .json({ error: "child does not match the record", code: "mismatch" });
      return;
    }

    try {
      const link = await prisma.$transaction(async (tx) => {
        // 1) child_hospital_link — iOS-side mapping
        const created = await tx.child_hospital_link.create({
          data: {
            parent_child_link_id: child.id,
            hospital_id: hospital.id,
            patient_id: patient.id,
            status: "active",
          },
        });
        // 2) user_patient — mirror to the web-side mapping so the same
        //    patient also shows up on myopiamanage.org for this user.
        //    upsert handles the case where the user already has the
        //    patient registered on web (just leave the existing row).
        await tx.user_patient.upsert({
          where: {
            user_id_patient_id: {
              user_id: user.sub,
              patient_id: patient.id,
            },
          },
          create: { user_id: user.sub, patient_id: patient.id },
          update: {},
        });
        // 3) patient_consent — 법정대리인 동의 기록. 동의는 스키마가 필수로 받는다.
        await tx.patient_consent.create({
          data: {
            patient_id: patient.id,
            given_by: user.sub,
            role: "legal_guardian",
            version: CONSENT_VERSION,
          },
        });
        // 4) 연동 전에 부모가 적어 둔 것을 이 병원 쪽으로 옮긴다.
        //
        //    연동 없이도 기록할 수 있게 되면서, 가입해서 몇 달 적다가
        //    나중에 병원을 연동하는 길이 생겼다. 그때 옮겨 주지 않으면
        //    의사는 연동 이후 것만 보게 된다 — 하필 "그동안 어떻게
        //    지냈나"를 묻는 자리에서 앞부분이 비어 있다.
        //
        //    부모가 옮겨 적은 검사값(child_record)은 보내지 않는다. 활동과
        //    부모 근시는 원래 부모가 답하는 정보지만, 안축장·도수는 병원이
        //    재는 값이다. 그게 차트에서 실제 측정값과 섞이면 어느 것이
        //    측정이고 어느 것이 기억인지 구분할 수 없고, 그 숫자로 근시
        //    진행을 판단한다.
        await backfillToPatient(tx, child.id, patient.id);

        return created;
      });
      res.status(201).json({
        hospitalId: hospital.id,
        hospitalName: hospitalDisplayName(hospital),
        hospitalCode: hospital.code,
        registrationNumber: body.registrationNumber,
        linkedAt: link.linked_at.toISOString(),
        patientId: patient.id,
      });
    } catch (e) {
      if (e instanceof PrismaClientKnownRequestError && e.code === "P2002") {
        res.status(409).json({
          error: "child is already linked to this hospital",
          code: "validation_error",
        });
        return;
      }
      throw e;
    }
  },
);

/** 표를 집는 데 실패했을 때. 트랜잭션을 되돌리려고 던진다. */
class InviteAlreadyUsed extends Error {}

/* ---- 연동 초대 --------------------------------------------------- *
 *                                                                    *
 * 병원이 만든 일회용 링크로 잇는다. 등록번호를 묻지 않으므로 대입할     *
 * 것이 없다. 토큰 자체가 병원이 이 부모에게 건넨 표다.                 *
 * ------------------------------------------------------------------ */

/** GET /api/mobile/link-invites/:token — 수락 전에 무엇을 잇는지 보여준다. */
router.get("/link-invites/:token", requireMobileAuth, async (req, res) => {
  const r = await resolveInvite(String(req.params.token));
  if ("problem" in r) {
    return res.status(410).json({
      error: "invite unusable",
      code: r.problem,
      ...("hospital" in r && r.hospital && { hospitalName: r.hospital.name, hospitalPhone: r.hospital.phone }),
    });
  }
  // 생년월일·성별은 내주지 않는다. 처방전 종이를 주운 사람이 그 값으로 아이를
  // 만들어 이을 수 있다. 보호자가 생년월일을 넣으면 verify 가 맞춰 보고 내준다.
  res.json({
    hospitalName: hospitalDisplayName(r.invite.hospital),
    expiresAt: r.invite.expires_at.toISOString(),
  });
});

/** 틀린 생년월일. 남은 횟수가 0 이면 초대가 폐기된 것이라 새 QR 을 안내한다. */
async function dobMismatch(res: express.Response, invite: { id: string; hospital: Parameters<typeof hospitalDisplayName>[0] & { phone: string | null } }) {
  const left = await noteWrongDob(invite.id);
  if (left === 0) {
    return res.status(410).json({
      error: "invite unusable",
      code: "revoked",
      hospitalName: hospitalDisplayName(invite.hospital),
      hospitalPhone: invite.hospital.phone,
    });
  }
  return res.status(409).json({ error: "date of birth does not match", code: "dob_mismatch", left });
}

/**
 * POST /api/mobile/link-invites/:token/verify — 보호자가 넣은 생년월일을 맞춰 본다.
 * 맞으면 생년월일·성별을 내준다(아이를 고르거나 새로 만들 때 쓴다).
 * 주소에 생년월일을 남기지 않으려고 POST 다.
 */
router.post(
  "/link-invites/:token/verify",
  requireMobileAuth,
  validateRequestBody(zod.object({ dateOfBirth: zod.string().date() })),
  async (req, res) => {
    const r = await resolveInvite(String(req.params.token));
    if ("problem" in r) {
      return res.status(410).json({
        error: "invite unusable",
        code: r.problem,
        ...("hospital" in r && r.hospital && { hospitalName: r.hospital.name, hospitalPhone: r.hospital.phone }),
      });
    }
    const entered = (req.body as { dateOfBirth: string }).dateOfBirth;
    const stored = await decryptOptional(r.invite.patient.encrypted_date_of_birth);
    // 처방전을 생년월일 없이 발행했으면 맞춰 볼 것이 없다. 보호자가 넣은 날짜를 그대로
    // 돌려주고, 연동할 때 고른 아이의 생년월일·성별로 병원 기록을 채운다(by-invite).
    // 종이 QR 을 가진 사람이 곧 보호자라는 전제 - 연동 QR 자체가 일회용 비밀 토큰이다.
    if (stored == null) {
      res.json({ dateOfBirth: entered, sex: r.invite.patient.sex });
      return;
    }
    const dob = dateOnly(stored);
    if (dob !== entered) return dobMismatch(res, r.invite);
    res.json({ dateOfBirth: dob, sex: r.invite.patient.sex });
  },
);

const acceptInviteSchema = zod.object({
  token: zod.string().min(10).max(200),
  guardianConsent: zod.literal(true), // hospitalLinkSchema 와 같은 이유
});

/** POST /api/mobile/children/:childId/hospital-links/by-invite */
router.post(
  "/children/:childId/hospital-links/by-invite",
  requireMobileAuth,
  validateRequestBody(acceptInviteSchema),
  async (req, res) => {
    const user = requireAppUser(req);
    const child = await loadOwnedChild(user.sub, String(req.params.childId));
    if (child == null) {
      res
        .status(404)
        .json({ error: "child not linkable", code: "child_not_linkable" });
      return;
    }

    const body = req.body as zod.infer<typeof acceptInviteSchema>;
    const r = await resolveInvite(body.token);
    if ("problem" in r) {
      return res.status(410).json({ error: "invite unusable", code: r.problem });
    }
    const invite = r.invite;

    // 초대가 곧 병원의 확인이지만, 엉뚱한 아이에 붙이는 실수는 막는다.
    // 부모가 아이를 여럿 등록해 두고 잘못 고를 수 있다.
    const patientDOB = await decryptOptional(invite.patient.encrypted_date_of_birth);
    // 생년월일이 다르면 verify 와 같이 센다 - 아이를 날짜만 바꿔 여러 번 만들어
    // 대입하는 길을 막는다. 성별만 다른 것은 잘못 고른 것이라 세지 않는다.
    // 병원 기록에 비어 있는 칸은 맞춰 보지 않고 아래에서 이 아이의 값으로 채운다.
    if (patientDOB != null && dateOnly(patientDOB) !== serializeDateOnly(child.date_of_birth)) {
      return dobMismatch(res, invite);
    }
    if (invite.patient.sex != null && invite.patient.sex !== child.sex) {
      return res.status(409).json({
        error: "child does not match the invited record",
        code: "mismatch",
      });
    }

    // 트랜잭션 밖에서 암호화한다(KMS 호출이 트랜잭션 시간을 잡아먹지 않게).
    const fillDob =
      patientDOB == null ? Uint8Array.from(await encryptSymmetric(serializeDateOnly(child.date_of_birth))) : null;

    try {
      await prisma.$transaction(async (tx) => {
        // 먼저 표를 쓴다. 조건을 걸어 두면 두 번 눌러도 한 번만 통과한다.
        const claimed = await tx.child_link_invite.updateMany({
          where: { id: invite.id, used_at: null, revoked_at: null },
          data: { used_at: new Date(), used_by: user.sub },
        });
        if (claimed.count === 0) {
          throw new InviteAlreadyUsed();
        }
        // 생년월일·성별 없이 발행한 처방전이면 이 아이의 값으로 병원 기록을 채운다.
        if (patientDOB == null || invite.patient.sex == null) {
          await tx.patient.update({
            where: { id: invite.patient_id },
            data: {
              ...(patientDOB == null && {
                encrypted_date_of_birth: fillDob!,
              }),
              ...(invite.patient.sex == null && { sex: child.sex }),
            },
          });
        }

        await tx.child_hospital_link.create({
          data: {
            parent_child_link_id: child.id,
            hospital_id: invite.hospital_id,
            patient_id: invite.patient_id,
            status: "active",
          },
        });
        // 본인 기록은 웹(myopiamanage)의 "내 아이" 목록에 넣지 않는다.
        if (!child.is_self) {
          await tx.user_patient.upsert({
            where: {
              user_id_patient_id: {
                user_id: user.sub,
                patient_id: invite.patient_id,
              },
            },
            create: { user_id: user.sub, patient_id: invite.patient_id },
            update: {},
          });
        }
        await tx.patient_consent.create({
          data: {
            patient_id: invite.patient_id,
            given_by: user.sub,
            role: child.is_self ? "patient" : "legal_guardian",
            version: CONSENT_VERSION,
          },
        });
        await backfillToPatient(tx, child.id, invite.patient_id);
      });
    } catch (e) {
      if (e instanceof InviteAlreadyUsed) {
        return res.status(410).json({ error: "invite unusable", code: "used" });
      }
      if (e instanceof PrismaClientKnownRequestError && e.code === "P2002") {
        return res.status(409).json({
          error: "child is already linked to this hospital",
          code: "validation_error",
        });
      }
      throw e;
    }

    res.status(201).json({
      hospitalId: invite.hospital.id,
      hospitalName: hospitalDisplayName(invite.hospital),
      hospitalCode: invite.hospital.code,
      patientId: invite.patient_id,
    });
  },
);

router.delete(
  "/children/:childId/hospital-links/:hospitalId",
  requireMobileAuth,
  async (req, res) => {
    const user = requireAppUser(req);
    const child = await loadOwnedChild(user.sub, String(req.params.childId));
    if (child == null) {
      res.status(404).json({ error: "child not found", code: "not_found" });
      return;
    }
    try {
      await prisma.$transaction(async (tx) => {
        // 1) Find the link first so we know which patient_id it pointed at.
        const existing = await tx.child_hospital_link.findUnique({
          where: {
            parent_child_link_id_hospital_id: {
              parent_child_link_id: child.id,
              hospital_id: String(req.params.hospitalId),
            },
          },
        });
        if (existing == null) {
          throw new PrismaClientKnownRequestError("link not found", {
            code: "P2025",
            clientVersion: "n/a",
          });
        }

        // 2) Delete the iOS-side mapping.
        await tx.child_hospital_link.delete({ where: { id: existing.id } });

        // 3) If the user has no remaining child_hospital_link rows
        //    pointing at this patient, also drop the web-side
        //    user_patient mirror so the patient stops showing up in
        //    myopiamanage.org's regular_user list. This only fires if
        //    the user_patient row was originally created by the iOS
        //    fan-out (or if the user has effectively unlinked via the
        //    iOS UI). Web users who linked the patient on web first
        //    will still have their own user_patient row which we
        //    don't recreate when deleting the child_hospital_link, so
        //    the conservative read here is: cleanup is a no-op when
        //    the user_patient was set up before any iOS link existed.
        const stillLinked = await tx.child_hospital_link.findFirst({
          where: {
            patient_id: existing.patient_id,
            parent_child_link: { user_id: user.sub },
          },
        });
        if (stillLinked == null) {
          await tx.user_patient.deleteMany({
            where: { user_id: user.sub, patient_id: existing.patient_id },
          });
        }
      });
      res.json({ ok: true });
    } catch (e) {
      if (e instanceof PrismaClientKnownRequestError && e.code === "P2025") {
        res.status(404).json({ error: "link not found", code: "not_found" });
        return;
      }
      throw e;
    }
  },
);

/* ------------------------------------------------------------------ *
 * Measurements (read-only aggregations across linked hospitals)       *
 * ------------------------------------------------------------------ */

const dateRangeSchema = zod.object({
  from: zod.string().date().optional(),
  to: zod.string().date().optional(),
});

function parseDateRange(query: unknown) {
  const parsed = dateRangeSchema.safeParse(query);
  if (!parsed.success) return null;
  const { from, to } = parsed.data;
  return {
    from: from ? new Date(from) : undefined,
    to: to ? new Date(to) : undefined,
  };
}

async function guardChild(
  req: express.Request,
  res: express.Response,
): Promise<{
  child: OwnedChild;
  patients: Awaited<ReturnType<typeof linkedPatientIds>>;
} | null> {
  const user = requireAppUser(req);
  const child = await findOwnedChild(String(req.params.childId), user.sub);
  if (child == null) {
    res.status(404).json({ error: "child not found", code: "not_found" });
    return null;
  }
  const patients = await linkedPatientIds(child);
  return { child, patients };
}

router.get(
  "/children/:childId/axial-length",
  requireMobileAuth,
  async (req, res) => {
    const loaded = await guardChild(req, res);
    if (!loaded) return;
    const { child, patients } = loaded;
    const range = parseDateRange(req.query);
    if (range == null) {
      res
        .status(400)
        .json({ error: "invalid date range", code: "validation_error" });
      return;
    }

    // 연동이 없어도 빈 배열로 끝내지 않는다. 보호자가 옮겨 적은 값은
    // 연동과 무관하게 쌓이는데, 여기서 잘라 내면 병원을 연결하기 전까지는
    // 자기가 적은 것도 차트에 못 올린다.
    const [rows, own] = await Promise.all([
      patients.length > 0
        ? prisma.measurement.findMany({
            where: {
              patient_id: { in: patients.map((p) => p.patientId) },
              date: { gte: range.from, lte: range.to },
            },
            include: { instrument: { select: { name: true, id: true } } },
            orderBy: { date: "asc" },
          })
        : Promise.resolve([]),
      prisma.child_record.findMany({
        where: {
          parent_child_link_id: child.childId,
          recorded_on: { gte: range.from, lte: range.to },
          OR: [{ axial_od: { not: null } }, { axial_os: { not: null } }],
        },
        orderBy: { recorded_on: "asc" },
      }),
    ]);

    const byPatient = new Map(patients.map((p) => [p.patientId, p]));
    // 한 배열로 내되 출처를 붙인다. 화면이 갈라 그릴 수 있어야 하고,
    // 합친 것을 다시 가르려면 결국 같은 표시가 필요하다.
    const out = [
      ...rows.map((m) => {
        const meta = byPatient.get(m.patient_id)!;
        return {
          source: "hospital" as const,
          date: serializeDateOnly(m.date),
          od: m.od,
          os: m.os,
          instrumentId: m.instrument.id,
          instrumentName: m.instrument.name,
          hospitalId: meta.hospitalId,
          hospitalName: meta.hospitalName,
        };
      }),
      ...own.map((r) => ({
        source: "parent" as const,
        date: serializeDateOnly(r.recorded_on),
        od: r.axial_od,
        os: r.axial_os,
        instrumentId: null,
        instrumentName: null,
        hospitalId: null,
        hospitalName: null,
        memo: r.memo,
      })),
    ].sort((a, b) => a.date.localeCompare(b.date));

    res.json(out);
  },
);

router.get(
  "/children/:childId/refractive-error",
  requireMobileAuth,
  async (req, res) => {
    const loaded = await guardChild(req, res);
    if (!loaded) return;
    const { child, patients } = loaded;
    const range = parseDateRange(req.query);
    if (range == null) {
      res
        .status(400)
        .json({ error: "invalid date range", code: "validation_error" });
      return;
    }

    // 안축장과 같다. 연동이 없어도 빈 배열로 끝내지 않는다 - 보호자가
    // 처방전을 보고 옮겨 적은 도수는 연동과 무관하게 쌓인다.
    const [rows, own] = await Promise.all([
      patients.length > 0
        ? prisma.refractive_error.findMany({
            where: {
              patient_id: { in: patients.map((p) => p.patientId) },
              date: { gte: range.from, lte: range.to },
            },
            include: { refractive_error_method: { select: { name: true } } },
            orderBy: { date: "asc" },
          })
        : Promise.resolve([]),
      prisma.child_record.findMany({
        where: {
          parent_child_link_id: child.childId,
          recorded_on: { gte: range.from, lte: range.to },
          OR: [{ sph_od: { not: null } }, { sph_os: { not: null } }],
        },
        orderBy: { recorded_on: "asc" },
      }),
    ]);

    const byPatient = new Map(patients.map((p) => [p.patientId, p]));
    // 구면(S)과 원주(C)를 그대로 내려준다. 구면대응(SE = S + C/2)으로
    // 접어 보내면 화면이 S 만 보는 쪽으로 돌아갈 길이 없어진다.
    const out = [
      ...rows.map((r) => {
        const meta = byPatient.get(r.patient_id)!;
        return {
          source: "hospital" as const,
          date: serializeDateOnly(r.date),
          od_sph: r.od_sph,
          od_cyl: r.od_cyl,
          os_sph: r.os_sph,
          os_cyl: r.os_cyl,
          method: r.refractive_error_method.name,
          hospitalId: meta.hospitalId,
          hospitalName: meta.hospitalName,
        };
      }),
      ...own.map((r) => ({
        source: "parent" as const,
        date: serializeDateOnly(r.recorded_on),
        od_sph: r.sph_od,
        od_cyl: r.cyl_od,
        os_sph: r.sph_os,
        os_cyl: r.cyl_os,
        method: null,
        hospitalId: null,
        hospitalName: null,
        memo: r.memo,
      })),
    ].sort((a, b) => a.date.localeCompare(b.date));

    res.json(out);
  },
);

router.get(
  "/children/:childId/mean-k",
  requireMobileAuth,
  async (req, res) => {
    const loaded = await guardChild(req, res);
    if (!loaded) return;
    const { patients } = loaded;
    if (patients.length === 0) {
      res.json([]);
      return;
    }
    const rows = await prisma.patient_k.findMany({
      where: { patient_id: { in: patients.map((p) => p.patientId) } },
    });
    const byPatient = new Map(patients.map((p) => [p.patientId, p]));
    res.json(
      rows.map((k) => {
        const meta = byPatient.get(k.patient_id)!;
        return {
          kType: k.k_type,
          od: k.od,
          os: k.os,
          hospitalId: meta.hospitalId,
          hospitalName: meta.hospitalName,
        };
      }),
    );
  },
);

router.get(
  "/children/:childId/treatments",
  requireMobileAuth,
  async (req, res) => {
    const loaded = await guardChild(req, res);
    if (!loaded) return;
    const { patients } = loaded;
    if (patients.length === 0) {
      res.json([]);
      return;
    }
    const rows = await prisma.patient_treatment.findMany({
      where: { patient_id: { in: patients.map((p) => p.patientId) } },
      include: { treatment: { select: { name: true } } },
      orderBy: { start_date: "asc" },
    });
    const byPatient = new Map(patients.map((p) => [p.patientId, p]));
    res.json(
      rows.map((t) => {
        const meta = byPatient.get(t.patient_id)!;
        return {
          id: t.id,
          treatment: t.treatment.name,
          startDate: serializeDateOnly(t.start_date),
          endDate: t.end_date ? serializeDateOnly(t.end_date) : null,
          hospitalId: meta.hospitalId,
          hospitalName: meta.hospitalName,
        };
      }),
    );
  },
);

/**
 * GET /api/mobile/children/:childId/hospital-prescriptions
 *
 * 연동된 병원이 발행한 안경 처방전. 보호자가 적은 처방(/prescriptions)과
 * 길을 나눈다 - 1.0.x 앱은 그쪽 응답에 lensType 이 꼭 있다고 보고 그리는데
 * 병원 처방에는 안경 종류가 없다.
 */
router.get(
  "/children/:childId/hospital-prescriptions",
  requireMobileAuth,
  async (req, res) => {
    const loaded = await guardChild(req, res);
    if (!loaded) return;
    const { patients } = loaded;
    if (patients.length === 0) {
      res.json({ prescriptions: [] });
      return;
    }
    const rows = await prisma.patient_prescription.findMany({
      where: { patient_id: { in: patients.map((p) => p.patientId) } },
      orderBy: [{ prescribed_on: "desc" }, { created_at: "desc" }],
      take: 200,
    });
    const byPatient = new Map(patients.map((p) => [p.patientId, p]));
    res.json({
      prescriptions: rows.map((r) => {
        const d = hospitalPrescriptionDTO(r);
        const eye = (e: typeof d.far) => ({
          sphOd: e.sph_od, sphOs: e.sph_os, cylOd: e.cyl_od, cylOs: e.cyl_os,
          axisOd: e.axis_od, axisOs: e.axis_os, prismOd: e.prism_od, prismOs: e.prism_os,
          baseOd: e.base_od, baseOs: e.base_os,
        });
        const meta = byPatient.get(r.patient_id)!;
        return {
          id: d.id,
          prescribedOn: d.prescribed_on,
          prescriberName: d.prescriber_name,
          far: eye(d.far),
          near: eye(d.near),
          pdFar: d.pd_far,
          pdNear: d.pd_near,
          addOd: d.add_od,
          addOs: d.add_os,
          note: d.note,
          remarkTags: d.remark_tags,
          prescriberLicense: d.prescriber_license,
          hospitalId: meta.hospitalId,
          hospitalName: meta.hospitalName,
        };
      }),
    });
  },
);

router.get(
  "/children/:childId/summary",
  requireMobileAuth,
  async (req, res) => {
    const loaded = await guardChild(req, res);
    if (!loaded) return;
    const { patients } = loaded;
    if (patients.length === 0) {
      res.json({
        latestAxial: null,
        latestRefractive: null,
        riskStatus: null,
        measurementCount: 0,
      });
      return;
    }
    const patientIds = patients.map((p) => p.patientId);
    const [latestAxial, latestRefractive, measurementCount] = await Promise.all([
      prisma.measurement.findFirst({
        where: { patient_id: { in: patientIds } },
        orderBy: { date: "desc" },
      }),
      prisma.refractive_error.findFirst({
        where: { patient_id: { in: patientIds } },
        orderBy: { date: "desc" },
      }),
      prisma.measurement.count({
        where: { patient_id: { in: patientIds } },
      }),
    ]);

    // Simple risk heuristic based on the latest axial length. The web app's
    // real risk model can replace this later without changing the contract.
    let riskStatus: "low" | "monitoring" | "moderate" | "high" | null = null;
    if (latestAxial) {
      const maxEye = Math.max(latestAxial.od ?? 0, latestAxial.os ?? 0);
      if (maxEye >= 26) riskStatus = "high";
      else if (maxEye >= 25) riskStatus = "moderate";
      else if (maxEye >= 24) riskStatus = "monitoring";
      else riskStatus = "low";
    }

    res.json({
      latestAxial: latestAxial
        ? {
            date: serializeDateOnly(latestAxial.date),
            od: latestAxial.od,
            os: latestAxial.os,
          }
        : null,
      latestRefractive: latestRefractive
        ? {
            date: serializeDateOnly(latestRefractive.date),
            od_sph: latestRefractive.od_sph,
            od_cyl: latestRefractive.od_cyl,
            os_sph: latestRefractive.os_sph,
            os_cyl: latestRefractive.os_cyl,
          }
        : null,
      riskStatus,
      measurementCount,
    });
  },
);

/* ------------------------------------------------------------------ *
 * Parent-entered data: parental refraction + lifestyle activity        *
 *                                                                      *
 * 저장은 아이(parent_child_link)에 한다. 예전에는 patient 에만 넣어서    *
 * 병원 연동이 없는 아이는 아무것도 남길 수 없었는데, 연동은 병원 참여에  *
 * 달려 있어 사용자가 통제할 수 없다.                                    *
 *                                                                      *
 * 연동이 있으면 patient 쪽에도 그대로 내보낸다 — 의사 화면이 보는 곳이   *
 * 거기다. 읽을 때는 둘을 합치고 같은 값은 한 번만 센다.                 *
 *                                                                      *
 * NOTE: parental_myopia rows are kept "current value only" — a PUT     *
 * deletes any existing rows for that patient+sex and inserts one new   *
 * row, since parental refraction doesn't change meaningfully over      *
 * time. Lifestyle activity rows are append-only timeline entries so    *
 * the web charts can show trend.                                       *
 * ------------------------------------------------------------------ */

const PARENT_SEX_VALUES = ["male", "female"] as const;
const MYOPIA_STATUS_VALUES = [
  "myopia",
  "high_myopia",
  "emmetropia",
  "hyperopia",
  "unknown",
] as const;

/** GET /api/mobile/children/:childId/parental-myopia
 * Returns the latest parental_myopia_status row for each parent_sex
 * across the linked patients. If multiple linked patients have rows we
 * trust them to be in sync (we always write through both); we report
 * the most recent timestamp.
 */
router.get(
  "/children/:childId/parental-myopia",
  requireMobileAuth,
  async (req, res) => {
    const userId = req.mobileUser!.sub;
    const child = await findOwnedChild(String(req.params.childId), userId);
    if (child == null) return res.status(404).json({ error: "child not found" });

    // 아이에 붙은 값이 먼저다. 없으면 이 기능이 생기기 전에 patient 로만
    // 들어간 값이 있을 수 있어 그쪽을 본다.
    const own =
      child.source === "app"
        ? await prisma.child_parental_myopia.findMany({
            where: { parent_child_link_id: child.childId },
          })
        : [];

    const links = await linkedPatientIds(child);
    const legacy =
      links.length > 0
        ? await prisma.patient_parental_myopia_status.findMany({
            where: { patient_id: { in: links.map((l) => l.patientId) } },
            orderBy: { timestamp: "desc" },
          })
        : [];

    // 한쪽 부모씩 따로 본다. 어머니만 새로 넣었다고 해서 예전에 patient 로만
    // 들어간 아버지 값이 화면에서 사라지면 안 된다.
    function pick(sex: SexEnum) {
      const mine = own.find((r) => r.parent_sex === sex);
      if (mine != null) {
        return {
          status: mine.status,
          sphOd: mine.sph_od,
          sphOs: mine.sph_os,
          recordedAt: mine.recorded_at.toISOString(),
        };
      }
      const old = legacy.find((r) => r.parent_sex === sex);
      return old
        ? {
            status: old.status,
            sphOd: null,
            sphOs: null,
            recordedAt: old.timestamp.toISOString(),
          }
        : null;
    }

    res.json({ mother: pick(SexEnum.female), father: pick(SexEnum.male) });
  },
);

/** PUT /api/mobile/children/:childId/parental-myopia
 *
 * Body: { mother?: { status: myopia_status } | null,
 *         father?: { status: myopia_status } | null }
 *
 * For each provided parent the server: (1) deletes existing rows for
 * (patient_id, parent_sex) on every linked patient; (2) inserts one new
 * row per linked patient. Pass `null` to clear ("Don't know" without
 * even storing 'unknown'); omit the key to leave that parent untouched.
 */
// 도수는 아는 부모만 적는다. -20 ~ +20 D 를 벗어난 값은 오타다.
const parentEntrySchema = zod.object({
  status: zod.enum(MYOPIA_STATUS_VALUES),
  sphOd: zod.number().min(-20).max(20).nullish(),
  sphOs: zod.number().min(-20).max(20).nullish(),
});

const parentalMyopiaUpdateSchema = zod.object({
  mother: parentEntrySchema.nullable().optional(),
  father: parentEntrySchema.nullable().optional(),
});

router.put(
  "/children/:childId/parental-myopia",
  requireMobileAuth,
  validateRequestBody(parentalMyopiaUpdateSchema),
  async (req, res) => {
    const userId = req.mobileUser!.sub;
    const child = await findOwnedChild(String(req.params.childId), userId);
    if (child == null) return res.status(404).json({ error: "child not found" });

    const links = await linkedPatientIds(child);
    // 연동이 없어도 저장한다. 아이에 붙는 자리가 따로 있다.
    if (links.length === 0 && child.source !== "app") {
      return res
        .status(400)
        .json({ error: "child has no linked hospitals to write to" });
    }

    const body = req.body as zod.infer<typeof parentalMyopiaUpdateSchema>;

    const tasks: {
      sex: SexEnum;
      status: MyopiaStatusEnum | null;
      sphOd: number | null;
      sphOs: number | null;
    }[] = [];
    for (const [key, sex] of [
      ["mother", SexEnum.female],
      ["father", SexEnum.male],
    ] as const) {
      if (!(key in body)) continue;
      const entry = body[key];
      tasks.push({
        sex,
        status: entry == null ? null : (entry.status as MyopiaStatusEnum),
        sphOd: entry?.sphOd ?? null,
        sphOs: entry?.sphOs ?? null,
      });
    }

    await prisma.$transaction(async (tx) => {
      for (const t of tasks) {
        if (child.source === "app") {
          await tx.child_parental_myopia.deleteMany({
            where: { parent_child_link_id: child.childId, parent_sex: t.sex },
          });
          if (t.status != null) {
            await tx.child_parental_myopia.create({
              data: {
                parent_child_link_id: child.childId,
                parent_sex: t.sex,
                status: t.status,
                sph_od: t.sphOd,
                sph_os: t.sphOs,
              },
            });
          }
        }

        if (links.length === 0) continue;
        // wipe existing rows for every linked patient + this parent_sex
        await tx.patient_parental_myopia_status.deleteMany({
          where: {
            patient_id: { in: links.map((l) => l.patientId) },
            parent_sex: t.sex,
          },
        });
        if (t.status == null) continue;
        // insert a fresh row on every linked patient
        await tx.patient_parental_myopia_status.createMany({
          data: links.map((l) => ({
            patient_id: l.patientId,
            parent_sex: t.sex,
            status: t.status as MyopiaStatusEnum,
            sph_od: t.sphOd,
            sph_os: t.sphOs,
          })),
        });
      }
    });

    res.json({ ok: true, hospitalsWritten: links.length });
  },
);

/** Lifestyle activity helpers
 *
 * Both nearwork and outdoor share the exact same shape — a tiny generic
 * keeps things terse while staying typesafe.
 */
type ActivityKind = "nearwork" | "outdoor";

const lifestyleEntrySchema = zod.object({
  // 앱의 "모름". 값을 모른다는 것도 기록이다 — 400 으로 되돌려 보내면
  // 그 선택지가 화면에만 있고 눌리지 않는다.
  hours: zod.number().int().min(0).max(24).nullable(),
  recordedAt: zod.string().datetime().optional(),
});

/** 한 번에 내려보내는 활동 이력 줄 수.
 *
 *  매일 적으면 1년에 365줄이 쌓이는데 화면은 최근 몇 줄만 그린다. 제한이
 *  없으면 쓸수록 응답이 무거워진다. 연동 병원 수만큼 같은 값이 겹쳐 오므로
 *  중복을 걷어낸 뒤에도 화면에 쓸 만큼 남도록 넉넉히 가져온다. */
const ACTIVITY_HISTORY_LIMIT = 60;

type ActivityEntryDTO = {
  id: string;
  hours: number | null;
  recordedAt: string;
  /** 보호자가 직접 적은 줄이면 true - 앱이 삭제 단추를 이 값으로 보인다. */
  editable: boolean;
};

async function listActivity(
  kind: ActivityKind,
  patientIds: string[],
): Promise<ActivityEntryDTO[]> {
  const where = { patient_id: { in: patientIds } };
  const take = ACTIVITY_HISTORY_LIMIT * Math.max(patientIds.length, 1);
  const rows =
    kind === "nearwork"
      ? await prisma.patient_nearwork_activity.findMany({
          where,
          orderBy: { timestamp: "desc" },
          take,
        })
      : await prisma.patient_outdoor_activity.findMany({
          where,
          orderBy: { timestamp: "desc" },
          take,
        });
  // collapse duplicates from fan-out: same (timestamp, hours) across
  // hospitals counts as a single entry.
  const seen = new Set<string>();
  const out: ActivityEntryDTO[] = [];
  for (const r of rows) {
    const key = `${r.timestamp.toISOString()}|${r.hours ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: r.id,
      hours: r.hours,
      recordedAt: r.timestamp.toISOString(),
      // 보호자가 앱에서 적은 줄만 지울 수 있다. 진료에서 넣은 값은 병원
      // 기록이 원본이다.
      editable: r.source === "parent",
    });
  }
  return out;
}

async function createActivity(
  kind: ActivityKind,
  links: { patientId: string }[],
  hours: number | null,
  recordedAt: Date,
) {
  const data = links.map((l) => ({
    patient_id: l.patientId,
    hours,
    timestamp: recordedAt,
    // 의사가 진료에서 넣은 것과 구분한다. 표시가 없으면 보호자 기록인 줄
    // 모르고 문진하며 덮어쓴다.
    source: "parent",
  }));
  if (kind === "nearwork") {
    await prisma.patient_nearwork_activity.createMany({ data });
  } else {
    await prisma.patient_outdoor_activity.createMany({ data });
  }
}

function makeActivityRoutes(kind: ActivityKind, urlSegment: string) {
  router.get(
    `/children/:childId/${urlSegment}`,
    requireMobileAuth,
    async (req, res) => {
      const userId = req.mobileUser!.sub;
      const child = await findOwnedChild(String(req.params.childId), userId);
      if (child == null) return res.status(404).json({ error: "child not found" });

      // 아이에 붙은 것 + 연동된 병원 것. 같은 값이 양쪽에 있으므로
      // (시각, 시간) 이 같으면 한 줄로 친다.
      const own =
        child.source === "app"
          ? await prisma.child_activity_log.findMany({
              where: { parent_child_link_id: child.childId, kind },
              orderBy: { recorded_at: "desc" },
              take: ACTIVITY_HISTORY_LIMIT,
            })
          : [];
      const links = await linkedPatientIds(child);
      const fromHospital =
        links.length > 0
          ? await listActivity(kind, links.map((l) => l.patientId))
          : [];

      const seen = new Set<string>();
      const entries: ActivityEntryDTO[] = [];
      for (const r of [
        ...own.map((r) => ({
          id: r.id,
          hours: r.hours,
          recordedAt: r.recorded_at.toISOString(),
          editable: true,
        })),
        ...fromHospital,
      ]) {
        const key = `${r.recordedAt}|${r.hours ?? ""}`;
        if (seen.has(key)) continue;
        seen.add(key);
        entries.push(r);
      }
      entries.sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
      res.json({ entries: entries.slice(0, ACTIVITY_HISTORY_LIMIT) });
    },
  );

  router.post(
    `/children/:childId/${urlSegment}`,
    requireMobileAuth,
    validateRequestBody(lifestyleEntrySchema),
    async (req, res) => {
      const userId = req.mobileUser!.sub;
      const child = await findOwnedChild(String(req.params.childId), userId);
      if (child == null) return res.status(404).json({ error: "child not found" });

      const links = await linkedPatientIds(child);
      // 연동이 없어도 저장한다. 아이에 붙는 자리가 따로 있다.
      if (links.length === 0 && child.source !== "app") {
        return res
          .status(400)
          .json({ error: "child has no linked hospitals to write to" });
      }

      const body = req.body as zod.infer<typeof lifestyleEntrySchema>;
      const recordedAt = body.recordedAt ? new Date(body.recordedAt) : new Date();
      if (child.source === "app") {
        await prisma.child_activity_log.create({
          data: {
            parent_child_link_id: child.childId,
            kind,
            hours: body.hours,
            recorded_at: recordedAt,
          },
        });
      }
      if (links.length > 0) {
        await createActivity(kind, links, body.hours, recordedAt);
      }

      res.status(201).json({
        ok: true,
        hours: body.hours,
        recordedAt: recordedAt.toISOString(),
        hospitalsWritten: links.length,
      });
    },
  );

  /**
   * DELETE /api/mobile/children/:childId/<segment>/:entryId
   *
   * 잘못 적은 한 줄을 지운다. 적을 때 아이 쪽 기록과 연동 병원마다 같은
   * 값을 한 벌씩 남기므로(fan-out), 한 벌만 지우면 다른 벌이 목록에 다시
   * 나타난다. 같은 시각·같은 값의 보호자 기록을 모두 지운다. 병원이 진료에서
   * 넣은 줄(source 가 parent 가 아닌 것)은 지우지 않는다.
   */
  router.delete(
    `/children/:childId/${urlSegment}/:entryId`,
    requireMobileAuth,
    async (req, res) => {
      const userId = req.mobileUser!.sub;
      const child = await findOwnedChild(String(req.params.childId), userId);
      if (child == null) return res.status(404).json({ error: "child not found", code: "not_found" });

      const entryId = String(req.params.entryId);
      if (!/^[0-9a-f-]{36}$/i.test(entryId)) {
        return res.status(404).json({ error: "entry not found", code: "not_found" });
      }
      const patientIds = (await linkedPatientIds(child)).map((l) => l.patientId);

      // 1) 아이 쪽 기록에서 찾는다.
      let target: { recordedAt: Date; hours: number | null } | null = null;
      if (child.source === "app") {
        const own = await prisma.child_activity_log.findFirst({
          where: { id: entryId, parent_child_link_id: child.childId, kind },
        });
        if (own) target = { recordedAt: own.recorded_at, hours: own.hours };
      }
      // 2) 없으면 연동 병원 쪽에서 찾는다. 아이의 환자 id 로 좁혀야 남의
      //    기록을 지울 수 없다.
      if (target == null && patientIds.length > 0) {
        const where = { id: entryId, patient_id: { in: patientIds } };
        const row =
          kind === "nearwork"
            ? await prisma.patient_nearwork_activity.findFirst({ where })
            : await prisma.patient_outdoor_activity.findFirst({ where });
        if (row) {
          if (row.source !== "parent") {
            return res
              .status(403)
              .json({ error: "병원에서 입력한 기록은 지울 수 없습니다.", code: "not_editable" });
          }
          target = { recordedAt: row.timestamp, hours: row.hours };
        }
      }
      if (target == null) {
        return res.status(404).json({ error: "entry not found", code: "not_found" });
      }

      const copies = {
        patient_id: { in: patientIds },
        timestamp: target.recordedAt,
        hours: target.hours,
        source: "parent",
      };
      await prisma.$transaction([
        ...(child.source === "app"
          ? [
              prisma.child_activity_log.deleteMany({
                where: {
                  parent_child_link_id: child.childId,
                  kind,
                  recorded_at: target.recordedAt,
                  hours: target.hours,
                },
              }),
            ]
          : []),
        ...(patientIds.length > 0
          ? [
              kind === "nearwork"
                ? prisma.patient_nearwork_activity.deleteMany({ where: copies })
                : prisma.patient_outdoor_activity.deleteMany({ where: copies }),
            ]
          : []),
      ]);
      res.json({ ok: true });
    },
  );
}

makeActivityRoutes("nearwork", "nearwork-activity");
makeActivityRoutes("outdoor", "outdoor-activity");

/** GET /api/mobile/children/:childId/lifestyle-reminder
 *
 * Returns a small summary used by the iOS reminder banner: the most
 * recent nearwork + outdoor entry timestamps, and a `dueForUpdate` flag
 * that the app uses to decide whether to nag the parent. The cadence is
 * 6 months — anything older than that triggers the banner.
 */
router.get(
  "/children/:childId/lifestyle-reminder",
  requireMobileAuth,
  async (req, res) => {
    const userId = req.mobileUser!.sub;
    const child = await findOwnedChild(String(req.params.childId), userId);
    if (child == null) return res.status(404).json({ error: "child not found" });

    const links = await linkedPatientIds(child);
    if (links.length === 0) {
      return res.json({
        dueForUpdate: false,
        nearwork: null,
        outdoor: null,
      });
    }
    const patientIds = links.map((l) => l.patientId);
    const [latestNearwork, latestOutdoor] = await Promise.all([
      prisma.patient_nearwork_activity.findFirst({
        where: { patient_id: { in: patientIds } },
        orderBy: { timestamp: "desc" },
      }),
      prisma.patient_outdoor_activity.findFirst({
        where: { patient_id: { in: patientIds } },
        orderBy: { timestamp: "desc" },
      }),
    ]);

    const SIX_MONTHS_MS = 1000 * 60 * 60 * 24 * 30 * 6;
    const now = Date.now();
    const isStale = (d: Date | null | undefined) =>
      d == null || now - d.getTime() > SIX_MONTHS_MS;

    res.json({
      dueForUpdate:
        isStale(latestNearwork?.timestamp) || isStale(latestOutdoor?.timestamp),
      nearwork: latestNearwork
        ? {
            hours: latestNearwork.hours,
            recordedAt: latestNearwork.timestamp.toISOString(),
          }
        : null,
      outdoor: latestOutdoor
        ? {
            hours: latestOutdoor.hours,
            recordedAt: latestOutdoor.timestamp.toISOString(),
          }
        : null,
    });
  },
);

/**
 * 아이에 붙어 있던 부모 입력값을 patient 쪽으로 복사한다.
 *
 * 이미 있는 줄은 건너뛴다 - 같은 병원을 끊었다 다시 이으면 두 번 도는데,
 * 그때마다 같은 값이 쌓이면 의사 화면의 이력이 부풀어 오른다.
 */
async function backfillToPatient(
  tx: Prisma.TransactionClient,
  parentChildLinkId: string,
  patientId: string,
): Promise<void> {
  const acts = await tx.child_activity_log.findMany({
    where: { parent_child_link_id: parentChildLinkId },
  });
  // 두 테이블의 델리게이트는 타입이 달라 변수 하나에 담을 수 없다.
  // 갈래마다 읽고 쓰되, 그 사이 계산은 한곳에 둔다.
  const toInsert = (
    rows: { hours: number | null; recorded_at: Date }[],
    existing: { timestamp: Date; hours: number | null }[],
  ) => {
    const seen = new Set(
      existing.map((e) => `${e.timestamp.toISOString()}|${e.hours ?? ""}`),
    );
    return rows
      .filter((r) => !seen.has(`${r.recorded_at.toISOString()}|${r.hours ?? ""}`))
      .map((r) => ({
        patient_id: patientId,
        hours: r.hours,
        timestamp: r.recorded_at,
        source: "parent",
      }));
  };

  const near = acts.filter((a) => a.kind === "nearwork");
  if (near.length > 0) {
    const data = toInsert(
      near,
      await tx.patient_nearwork_activity.findMany({
        where: { patient_id: patientId },
        select: { timestamp: true, hours: true },
      }),
    );
    if (data.length > 0) await tx.patient_nearwork_activity.createMany({ data });
  }

  const out = acts.filter((a) => a.kind === "outdoor");
  if (out.length > 0) {
    const data = toInsert(
      out,
      await tx.patient_outdoor_activity.findMany({
        where: { patient_id: patientId },
        select: { timestamp: true, hours: true },
      }),
    );
    if (data.length > 0) await tx.patient_outdoor_activity.createMany({ data });
  }

  // 부모 근시는 빈 자리만 채운다.
  //
  // 병원이 이미 문진으로 받아 둔 값이 있을 수 있는데, 연동했다는 이유만으로
  // 그걸 덮으면 의사가 직접 적은 것이 조용히 사라진다. 부모가 앱에서
  // 고쳐 넣는 것은 지금처럼 PUT 이 덮어쓴다 — 그건 사용자가 그 순간
  // 의도한 행동이다.
  const parental = await tx.child_parental_myopia.findMany({
    where: { parent_child_link_id: parentChildLinkId },
  });
  for (const p of parental) {
    const already = await tx.patient_parental_myopia_status.findFirst({
      where: { patient_id: patientId, parent_sex: p.parent_sex as SexEnum },
    });
    if (already != null) continue;
    await tx.patient_parental_myopia_status.create({
      data: {
        patient_id: patientId,
        parent_sex: p.parent_sex as SexEnum,
        status: p.status as MyopiaStatusEnum,
        sph_od: p.sph_od,
        sph_os: p.sph_os,
        // 옮겨 적는 것이지 지금 답한 것이 아니다. 부모가 적은 날을 남긴다.
        timestamp: p.recorded_at,
      },
    });
  }
}

/* ================================================================== *
 * Community board (자유게시판)                                         *
 *                                                                    *
 * Posts and comments are soft-deleted via the deleted_at column —    *
 * we never DELETE rows so reply chains remain navigable. The API     *
 * filters out deleted rows for everyone except the original author,  *
 * who instead sees a tombstoned placeholder body so they know the    *
 * delete actually took effect.                                       *
 *                                                                    *
 * Likes are idempotent on the DB side via composite primary keys —   *
 * POST /like twice is a no-op, DELETE /like is also idempotent.      *
 * ================================================================== */

const POST_LIST_PAGE_SIZE = 20;
const COMMENT_PAGE_SIZE = 200; // realistically a single post won't exceed this

// Guests can read the community (optionalMobileAuth), but likedByMe/isMe are
// per-viewer. Rather than making the `likes` include conditional (messy
// Prisma/TS typing), a guest's viewerId falls back to this sentinel — a
// well-formed UUID that can never match a real user row — so the "did this
// viewer like it" filter always resolves to "no" instead of "any user".
const NO_VIEWER = "00000000-0000-0000-0000-000000000000";

type CommunityAuthorDTO = {
  id: string;
  username: string | null;
  isMe: boolean;
};

async function authorDTO(userId: string, viewerId: string): Promise<CommunityAuthorDTO> {
  const u = await prisma.user.findUnique({ where: { id: userId } });
  return {
    id: userId,
    username: u?.nickname ?? null,
    isMe: userId === viewerId,
  };
}

/** GET /api/mobile/community/posts?cursor=<id>&pageSize=20
 *
 * Reverse-chronological feed. Pagination uses created_at + id as a
 * keyset cursor so it survives concurrent inserts without dupes/gaps.
 */
router.get("/community/posts", optionalMobileAuth, async (req, res) => {
  const viewerId = req.mobileUser?.sub ?? NO_VIEWER;
  const pageSize = Math.min(
    Number.parseInt(String(req.query.pageSize ?? POST_LIST_PAGE_SIZE), 10) ||
      POST_LIST_PAGE_SIZE,
    50,
  );
  const cursor = typeof req.query.cursor === "string" ? req.query.cursor : null;
  const categoryParam = String(req.query.category ?? "");
  const category: PostCategory | null = POST_CATEGORIES.includes(
    categoryParam as PostCategory,
  )
    ? (categoryParam as PostCategory)
    : null;
  // 치료탭의 치료별 화면이 그 치료의 후기만 받아 가려고 쓴다.
  const treatmentParam = String(req.query.treatment ?? "");
  const treatment = TREATMENT_CATEGORIES.includes(
    treatmentParam as (typeof TREATMENT_CATEGORIES)[number],
  )
    ? treatmentParam
    : null;

  // 전문가 상담 화면의 '답변 완료 / 답변 대기'. 병원 답변(community_answer) 기준.
  const answeredParam = String(req.query.answered ?? "");
  const answered =
    answeredParam === "true" ? true : answeredParam === "false" ? false : null;

  const cursorRow = cursor
    ? await prisma.community_post.findUnique({ where: { id: cursor } })
    : null;

  const notBlocked = await authorBlockFilter(req.mobileUser?.sub);

  const rows = await prisma.community_post.findMany({
    where: {
      deleted_at: null,
      ...notBlocked,
      // 커뮤니티 '전체'에는 전문가 상담 질문을 섞지 않는다. 그 화면에서 따로 본다.
      ...(category != null ? { category } : { category: { not: "expert" } }),
      ...(treatment != null && { treatment_category: treatment }),
      ...(answered === true && { answers: { some: { deleted_at: null } } }),
      ...(answered === false && { answers: { none: { deleted_at: null } } }),
      ...(cursorRow != null && {
        OR: [
          { created_at: { lt: cursorRow.created_at } },
          {
            created_at: cursorRow.created_at,
            id: { lt: cursorRow.id },
          },
        ],
      }),
    },
    orderBy: [{ created_at: "desc" }, { id: "desc" }],
    take: pageSize + 1, // fetch one extra to know if there's more
    include: {
      _count: { select: { comments: true, likes: true, answers: { where: { deleted_at: null } } } },
      likes: { where: { user_id: viewerId }, take: 1 },
      user: true,
    },
  });

  const hasMore = rows.length > pageSize;
  const slice = rows.slice(0, pageSize);
  const nextCursor = hasMore ? slice[slice.length - 1].id : null;

  res.json({
    posts: slice.map((p) => ({
      id: p.id,
      title: p.title,
      category: p.category,
      treatmentCategory: p.treatment_category,
      bodyPreview: p.body.length > 200 ? p.body.slice(0, 200) + "…" : p.body,
      imageUrls: p.image_urls,
      author: {
        id: p.user_id,
        username: p.user.nickname,
        isMe: p.user_id === viewerId,
      },
      createdAt: p.created_at.toISOString(),
      updatedAt: p.updated_at.toISOString(),
      commentCount: p._count.comments + p._count.answers,
      answerCount: p._count.answers,
      likeCount: p._count.likes,
      likedByMe: p.likes.length > 0,
    })),
    nextCursor,
  });
});

/**
 * GET /api/mobile/community/expert-hospitals — 전문가 상담 화면의 '답변한 병원'.
 *
 * 시술/수술 질문에 답한 병원을 답변 많은 순으로. 공개된 병원 프로필의 이름·대표
 * 사진을 쓰고, 프로필이 있으면 누를 때 갈 병원 페이지(kakaoPlaceId)를 준다.
 * 지금 구독 중인지는 보지 않는다 - 예전에 답한 병원도 그 답은 남아 있다.
 */
router.get("/community/expert-hospitals", async (_req, res) => {
  const counts = await prisma.community_answer.groupBy({
    by: ["hospital_account_id"],
    where: { deleted_at: null, post: { deleted_at: null, category: "expert" } },
    _count: { _all: true },
    orderBy: { _count: { hospital_account_id: "desc" } },
    take: 20,
  });
  const ids = counts.map((c) => c.hospital_account_id);
  const [accounts, profiles] = await Promise.all([
    prisma.hospital_account.findMany({ where: { id: { in: ids } }, select: { id: true, hospital_name: true } }),
    prisma.hospital_profile.findMany({
      where: { owner_account_id: { in: ids }, status: "published" },
      select: { owner_account_id: true, name: true, thumbnail_url: true, kakao_place_id: true },
    }),
  ]);
  const nameOf = new Map(accounts.map((a) => [a.id, a.hospital_name]));
  const profileOf = new Map(profiles.map((p) => [p.owner_account_id, p]));
  res.json({
    hospitals: counts.map((c) => {
      const prof = profileOf.get(c.hospital_account_id);
      return {
        hospitalName: prof?.name ?? nameOf.get(c.hospital_account_id) ?? "",
        thumbnailUrl: prof?.thumbnail_url ?? null,
        kakaoPlaceId: prof?.kakao_place_id ?? null,
        answerCount: c._count._all,
      };
    }),
  });
});

// "general" is 시술/수술 질문; "chat" is 자유수다 (free talk).
// "expert" 는 전문가 상담 - 회원은 질문만, 프리미엄 구독 안과만 답한다(partnerQuestions.ts).
// 커뮤니티 목록·인기글에는 섞지 않고 전문가 상담 화면에서만 보인다.
const POST_CATEGORIES = ["review", "general", "chat", "expert"] as const;
type PostCategory = (typeof POST_CATEGORIES)[number];

/** 치료탭의 다섯 항목. myodoc TreatmentCategoryScreen, myopia
 *  treatmentCategories.ts 와 같은 키를 쓴다. `dreamLens` 는 이미 그 키로
 *  태그된 병원 프로필이 있어 그대로 두었다. */
const TREATMENT_CATEGORIES = [
  "dreamLens",
  "myopiaGlasses",
  "atropine",
  "misight",
  "lasik",
  "other",
] as const;

/** 먼저 POST /community/uploads 로 올리고 받은 주소를 적는다. */
const imageUrlsSchema = zod
  .array(zod.string().refine(isCommunityImageUrl, "not an uploaded community image"))
  .max(3);

const createPostSchema = zod.object({
  title: zod.string().trim().min(1).max(200),
  body: zod.string().trim().min(1).max(20_000),
  category: zod.enum(POST_CATEGORIES).optional(),
  treatmentCategory: zod.enum(TREATMENT_CATEGORIES).nullish(),
  imageUrls: imageUrlsSchema.optional(),
});

/** 치료 태그는 치료후기에만 의미가 있다. 자유수다 글에 드림렌즈 태그가
 *  붙으면 치료 화면의 후기 목록에 잡담이 섞인다. */
function treatmentTagFor(
  category: string,
  tag: string | null | undefined,
): string | null {
  return category === "review" ? (tag ?? null) : null;
}

/** POST /api/mobile/community/posts */
router.post(
  "/community/posts",
  requireMobileAuth,
  validateRequestBody(createPostSchema),
  async (req, res) => {
    const userId = req.mobileUser!.sub;
    const { title, body, category, treatmentCategory, imageUrls } = req.body as zod.infer<
      typeof createPostSchema
    >;
    const resolved = category ?? "general";
    const post = await prisma.community_post.create({
      data: {
        user_id: userId,
        title,
        body,
        category: resolved,
        treatment_category: treatmentTagFor(resolved, treatmentCategory),
        image_urls: imageUrls ?? [],
      },
    });
    res.status(201).json({
      id: post.id,
      title: post.title,
      body: post.body,
      category: post.category,
      treatmentCategory: post.treatment_category,
      imageUrls: post.image_urls,
      author: await authorDTO(userId, userId),
      createdAt: post.created_at.toISOString(),
      updatedAt: post.updated_at.toISOString(),
      commentCount: 0,
      likeCount: 0,
      likedByMe: false,
    });
  },
);

/**
 * GET /api/mobile/community/posts/popular — the home screen's 인기글.
 *
 * Ranking, not raw counts. Three signals, weighted by how much effort each one
 * takes: a view is a glance, a like/vote is a tap, a comment is someone writing
 * something. Views alone would reward clickbait titles; likes alone put a post
 * with two hearts above one people are actually reading.
 *
 * Posts only. Polls are ranked by /polls/popular and shown as their own section,
 * because a poll and a post aren't the same thing to read — mixed into one list
 * the poll just looks like a post with a strange title.
 *
 * Then it decays with age, so the section answers "what's live today" instead
 * of showing the same all-time winners forever. The candidate window is a week
 * rather than a calendar day on purpose — on a quiet day, "today only" leaves
 * the home screen with an empty section, which looks broken rather than quiet.
 */
/** Display names for a set of user ids in one query. Polls carry no `user`
 *  relation, so their authors have to be resolved separately from posts'. */
async function usernameMapFor(userIds: string[]): Promise<Map<string, string | null>> {
  const unique = [...new Set(userIds)];
  if (unique.length === 0) return new Map();
  const rows = await prisma.user.findMany({
    where: { id: { in: unique } },
    select: { id: true, nickname: true },
  });
  return new Map(rows.map((r) => [r.id, r.nickname]));
}


router.get("/community/posts/popular", optionalMobileAuth, async (req, res) => {
  const limit = Math.min(Math.max(Number.parseInt(String(req.query.limit ?? "3"), 10) || 3, 1), 10);
  const since = popularSince();
  const notBlocked = await authorBlockFilter(req.mobileUser?.sub);

  const rows = await prisma.community_post.findMany({
    where: { deleted_at: null, category: { not: "expert" }, created_at: { gte: since }, ...notBlocked },
    include: {
      _count: { select: { comments: { where: { deleted_at: null } }, likes: true, answers: { where: { deleted_at: null } } } },
      user: true,
    },
    // Bounded so the scoring below stays cheap; a week of posts is small today.
    // The ordering matters even so: without it the 200 rows we keep are an
    // arbitrary slice once a week exceeds that, and a genuinely popular post
    // could be dropped before scoring ever sees it. Newest-first also lines up
    // with the decay, which already favours recent posts.
    orderBy: { created_at: "desc" },
    take: 200,
  });

  const viewerId = req.mobileUser?.sub ?? NO_VIEWER;
  const now = Date.now();

  const score = (views: number, taps: number, comments: number, createdAt: Date) =>
    hotScore(views, taps, comments, createdAt, now);

  type Item = { createdAt: Date; score: number; dto: Record<string, unknown> };

  /** 글 한 건을 점수와 DTO로. 창 안/밖 두 곳에서 같은 모양이 필요하다. */
  const toItem = (p: (typeof rows)[number]): Item => ({
    createdAt: p.created_at,
    score: score(p.view_count, p._count.likes, p._count.comments, p.created_at),
    dto: {
      id: p.id,
      title: p.title,
      category: p.category,
      treatmentCategory: p.treatment_category,
      bodyPreview: p.body.replace(/\s+/g, " ").trim().slice(0, 120),
      author: {
        id: p.user_id,
        username: p.user.nickname,
        isMe: p.user_id === viewerId,
      },
      // 홈 인기글 썸네일. 커뮤니티 목록과 같은 모양으로 보낸다.
      imageUrls: p.image_urls,
      createdAt: p.created_at.toISOString(),
      viewCount: p.view_count,
      likeCount: p._count.likes,
      commentCount: p._count.comments + p._count.answers,
    },
  });

  const postItems: Item[] = rows.map(toItem);

  const all = postItems;
  const ranked = all
    // Something nobody has touched isn't "popular", however new it is.
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  // Top up with the newest items when too few have any engagement yet.
  // A young board has almost nothing liked or commented on, and a home section
  // headed "인기글" showing a single row reads as broken rather than quiet.
  // Ranked items keep their order and always come first; the filler is only
  // ever what's left over.
  const chosen = [...ranked];
  const topUp = (items: Item[]) => {
    const taken = new Set(chosen.map((x) => x.dto.id));
    for (const x of [...items].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())) {
      if (chosen.length >= limit) break;
      if (!taken.has(x.dto.id)) chosen.push(x);
    }
  };
  topUp(all);

  // 창(7일) 안이 통째로 비면 위 채우기도 채울 것이 없어 섹션이 사라진다.
  // 홈에서 커뮤니티가 아예 안 보이면 사용자는 그런 기능이 있는 줄도 모르게
  // 되는데, 이건 조용한 것보다 나쁘다. 그래서 창 밖에서라도 최신 글을 가져온다.
  //
  // 창을 늘리지 않는 이유: 7일은 "지금 살아있는 글"이라는 랭킹의 뜻을 지탱하는
  // 값이다. 늘리면 3주 전 글이 계속 '인기글'로 앉아 있게 된다. 대신 창 밖에서
  // 채웠다는 사실을 클라이언트에 알려, 제목을 '인기글'이 아니라 '새 글'로
  // 바꿔 달게 한다 - 오래된 글을 인기글이라 부르지 않는 것이 핵심이다.
  if (chosen.length < limit) {
    const older = await prisma.community_post.findMany({
      where: { deleted_at: null, category: { not: "expert" }, created_at: { lt: since }, ...notBlocked },
      include: {
        _count: { select: { comments: { where: { deleted_at: null } }, likes: true, answers: { where: { deleted_at: null } } } },
        user: true,
      },
      orderBy: { created_at: "desc" },
      take: limit,
    });
    topUp(older.map(toItem));
  }

  res.json({
    posts: chosen.map((x) => x.dto),
    // 랭킹에 오른 글이 하나도 없으면 이 목록은 '인기글'이 아니라 '새 글'이다.
    fallback: ranked.length === 0,
  });
});

/** GET /api/mobile/community/posts/:id */
router.get("/community/posts/:id", optionalMobileAuth, async (req, res) => {
  const viewerId = req.mobileUser?.sub ?? NO_VIEWER;
  const post = await prisma.community_post.findUnique({
    where: { id: String(req.params.id) },
    include: {
      _count: { select: { comments: { where: { deleted_at: null } }, likes: true, answers: { where: { deleted_at: null } } } },
      likes: { where: { user_id: viewerId }, take: 1 },
      user: true,
    },
  });
  if (post == null || post.deleted_at != null) {
    return res.status(404).json({ error: "post not found" });
  }

  // Count the read, but not the author re-reading their own post — otherwise
  // "인기글" rewards whoever refreshes their own thread the most. Fire and
  // forget: a failed counter must never fail the read.
  if (post.user_id !== viewerId) {
    prisma.community_post
      .update({ where: { id: post.id }, data: { view_count: { increment: 1 } } })
      .catch((err) => console.error("[views] increment failed", err));
  }

  res.json({
    id: post.id,
    title: post.title,
    body: post.body,
    category: post.category,
    treatmentCategory: post.treatment_category,
    imageUrls: post.image_urls,
    viewCount: post.view_count,
    author: {
      id: post.user_id,
      username: post.user.nickname,
      isMe: post.user_id === viewerId,
    },
    createdAt: post.created_at.toISOString(),
    updatedAt: post.updated_at.toISOString(),
    commentCount: post._count.comments + post._count.answers,
    likeCount: post._count.likes,
    likedByMe: post.likes.length > 0,
  });
});

const updatePostSchema = zod.object({
  title: zod.string().trim().min(1).max(200).optional(),
  body: zod.string().trim().min(1).max(20_000).optional(),
  treatmentCategory: zod.enum(TREATMENT_CATEGORIES).nullish(),
  /** 보내면 통째로 바꾼다. 지운 사진은 목록에서 빼고 보낸다. */
  imageUrls: imageUrlsSchema.optional(),
});

/** PATCH /api/mobile/community/posts/:id — author only */
router.patch(
  "/community/posts/:id",
  requireMobileAuth,
  validateRequestBody(updatePostSchema),
  async (req, res) => {
    const userId = req.mobileUser!.sub;
    const post = await prisma.community_post.findUnique({
      where: { id: String(req.params.id) },
    });
    if (post == null || post.deleted_at != null) {
      return res.status(404).json({ error: "post not found" });
    }
    if (post.user_id !== userId) {
      return res.status(403).json({ error: "not your post" });
    }
    const { treatmentCategory, imageUrls, ...data } = req.body as zod.infer<
      typeof updatePostSchema
    >;
    if (
      data.title == null &&
      data.body == null &&
      treatmentCategory === undefined &&
      imageUrls === undefined
    ) {
      return res.status(400).json({ error: "nothing to update" });
    }
    const updated = await prisma.community_post.update({
      where: { id: post.id },
      data: {
        ...data,
        // 게시판은 수정으로 바뀌지 않으므로 저장된 category 로 판단한다.
        ...(treatmentCategory !== undefined && {
          treatment_category: treatmentTagFor(post.category, treatmentCategory),
        }),
        ...(imageUrls !== undefined && { image_urls: imageUrls }),
      },
    });
    res.json({
      id: updated.id,
      title: updated.title,
      body: updated.body,
      treatmentCategory: updated.treatment_category,
      imageUrls: updated.image_urls,
      updatedAt: updated.updated_at.toISOString(),
    });
  },
);

/** DELETE /api/mobile/community/posts/:id — soft-delete; author only */
router.delete("/community/posts/:id", requireMobileAuth, async (req, res) => {
  const userId = req.mobileUser!.sub;
  const post = await prisma.community_post.findUnique({
    where: { id: String(req.params.id) },
  });
  if (post == null || post.deleted_at != null) {
    return res.status(404).json({ error: "post not found" });
  }
  if (post.user_id !== userId) {
    return res.status(403).json({ error: "not your post" });
  }
  await prisma.community_post.update({
    where: { id: post.id },
    data: { deleted_at: new Date() },
  });
  res.json({ ok: true });
});

/** GET /api/mobile/community/posts/:id/comments
 *
 * Returns a flat list of comments ordered by created_at ASC, with the
 * parent_comment_id set for replies. The client rebuilds the
 * top-level → replies tree (one level deep is enough for v1).
 *
 * Deleted comments are returned with body=null + deleted=true so the
 * UI can render a "(deleted)" placeholder rather than disappearing
 * mid-thread.
 */
router.get(
  "/community/posts/:id/comments",
  optionalMobileAuth,
  async (req, res) => {
    const viewerId = req.mobileUser?.sub ?? NO_VIEWER;
    const postExists = await prisma.community_post.findFirst({
      where: { id: String(req.params.id), deleted_at: null },
      select: { id: true },
    });
    if (postExists == null) return res.status(404).json({ error: "post not found" });

    // 전문가 상담 질문에 프리미엄 안과가 단 답변(partnerQuestions.ts). 회원 댓글과
    // 따로 싣는다 - 차단은 회원끼리의 일이라 병원 답변에는 걸지 않는다.
    const answers = await prisma.community_answer.findMany({
      where: { post_id: postExists.id, deleted_at: null },
      orderBy: { created_at: "asc" },
      select: {
        id: true,
        body: true,
        created_at: true,
        updated_at: true,
        hospital_account_id: true,
        account: { select: { hospital_name: true } },
      },
    });
    // 답변에 병원 프로필(앱 치료 탭의 병원 페이지)을 붙인다 - 이름·대표 사진을 거기서
    // 쓰고, 누르면 그 페이지로 간다. 병원은 사진을 파트너 웹 프로필에서 바꾼다.
    // 프로필이 없거나 공개 전이면 가입 때 적은 병원 이름만 쓴다.
    const answerProfiles = answers.length
      ? await prisma.hospital_profile.findMany({
          where: {
            owner_account_id: { in: [...new Set(answers.map((a) => a.hospital_account_id))] },
            status: "published",
          },
          select: { owner_account_id: true, name: true, thumbnail_url: true, kakao_place_id: true },
        })
      : [];
    const profileOf = new Map(answerProfiles.map((p) => [p.owner_account_id, p]));

    const notBlocked = await authorBlockFilter(req.mobileUser?.sub);
    const rows = await prisma.community_comment.findMany({
      where: { post_id: String(req.params.id), ...notBlocked },
      orderBy: [{ created_at: "asc" }, { id: "asc" }],
      take: COMMENT_PAGE_SIZE,
      include: {
        _count: { select: { likes: true } },
        likes: { where: { user_id: viewerId }, take: 1 },
        user: true,
      },
    });

    res.json({
      comments: rows.map((c) => ({
        id: c.id,
        postId: c.post_id,
        parentCommentId: c.parent_comment_id,
        body: c.deleted_at != null ? null : c.body,
        deleted: c.deleted_at != null,
        author: {
          id: c.user_id,
          username: c.user.nickname,
          isMe: c.user_id === viewerId,
        },
        createdAt: c.created_at.toISOString(),
        updatedAt: c.updated_at.toISOString(),
        likeCount: c._count.likes,
        likedByMe: c.likes.length > 0,
      })),
      answers: answers.map((a) => {
        const prof = profileOf.get(a.hospital_account_id);
        return {
        id: a.id,
        hospitalName: prof?.name ?? a.account.hospital_name,
        thumbnailUrl: prof?.thumbnail_url ?? null,
        kakaoPlaceId: prof?.kakao_place_id ?? null,
        body: a.body,
        createdAt: a.created_at.toISOString(),
        updatedAt: a.updated_at.toISOString(),
        };
      }),
    });
  },
);

const createCommentSchema = zod.object({
  body: zod.string().trim().min(1).max(5_000),
  parentCommentId: zod.string().uuid().nullable().optional(),
});

/** POST /api/mobile/community/posts/:id/comments
 *
 * `parentCommentId` is optional; pass it to make the comment a reply.
 * Replies-of-replies are flattened — if the supplied parent itself has
 * a parent, we use its parent's id instead so the tree never goes
 * deeper than one level.
 */
router.post(
  "/community/posts/:id/comments",
  requireMobileAuth,
  validateRequestBody(createCommentSchema),
  async (req, res) => {
    const userId = req.mobileUser!.sub;
    const postId = String(req.params.id);
    const post = await prisma.community_post.findFirst({
      where: { id: postId, deleted_at: null },
      select: { id: true, category: true },
    });
    if (post == null) return res.status(404).json({ error: "post not found" });
    // 전문가 상담은 프리미엄 안과만 답한다(파트너 웹). 회원 댓글은 받지 않는다.
    if (post.category === "expert") {
      return res.status(403).json({
        error: "이 게시판의 질문에는 인증 안과만 답변할 수 있어요.",
        code: "hospital_only",
      });
    }

    const { body, parentCommentId } = req.body as zod.infer<
      typeof createCommentSchema
    >;

    let resolvedParentId: string | null = null;
    if (parentCommentId != null) {
      const parent = await prisma.community_comment.findUnique({
        where: { id: parentCommentId },
      });
      if (parent == null || parent.post_id !== postId || parent.deleted_at != null) {
        return res.status(400).json({ error: "invalid parentCommentId" });
      }
      // Flatten one level: a reply to a reply attaches to the top-level comment.
      resolvedParentId = parent.parent_comment_id ?? parent.id;
    }

    const comment = await prisma.community_comment.create({
      data: {
        post_id: postId,
        user_id: userId,
        parent_comment_id: resolvedParentId,
        body,
      },
    });

    // A reply pings the person replied to; a top-level comment pings the post
    // author. Both, when they're the same person, would be one ping too many.
    const postRow = await prisma.community_post.findUnique({
      where: { id: postId },
      select: { user_id: true, title: true },
    });
    if (resolvedParentId != null) {
      const parent = await prisma.community_comment.findUnique({
        where: { id: resolvedParentId },
        select: { user_id: true },
      });
      if (parent != null) {
        await notify({
          userId: parent.user_id,
          actorUserId: userId,
          type: "post_reply",
          targetType: "post",
          targetId: postId,
          title: postRow?.title,
          preview: body,
        });
      }
    } else if (postRow != null) {
      await notify({
        userId: postRow.user_id,
        actorUserId: userId,
        type: "post_comment",
        targetType: "post",
        targetId: postId,
        title: postRow.title,
        preview: body,
      });
    }

    res.status(201).json({
      id: comment.id,
      postId: comment.post_id,
      parentCommentId: comment.parent_comment_id,
      body: comment.body,
      deleted: false,
      author: await authorDTO(userId, userId),
      createdAt: comment.created_at.toISOString(),
      updatedAt: comment.updated_at.toISOString(),
      likeCount: 0,
      likedByMe: false,
    });
  },
);

const updateCommentSchema = zod.object({
  body: zod.string().trim().min(1).max(5_000),
});

/** PATCH /api/mobile/community/comments/:id — author only */
router.patch(
  "/community/comments/:id",
  requireMobileAuth,
  validateRequestBody(updateCommentSchema),
  async (req, res) => {
    const userId = req.mobileUser!.sub;
    const comment = await prisma.community_comment.findUnique({
      where: { id: String(req.params.id) },
    });
    if (comment == null || comment.deleted_at != null) {
      return res.status(404).json({ error: "comment not found" });
    }
    if (comment.user_id !== userId) {
      return res.status(403).json({ error: "not your comment" });
    }
    const updated = await prisma.community_comment.update({
      where: { id: comment.id },
      data: { body: (req.body as zod.infer<typeof updateCommentSchema>).body },
    });
    res.json({ id: updated.id, body: updated.body });
  },
);

/** DELETE /api/mobile/community/comments/:id — soft-delete; author only */
router.delete(
  "/community/comments/:id",
  requireMobileAuth,
  async (req, res) => {
    const userId = req.mobileUser!.sub;
    const comment = await prisma.community_comment.findUnique({
      where: { id: String(req.params.id) },
    });
    if (comment == null || comment.deleted_at != null) {
      return res.status(404).json({ error: "comment not found" });
    }
    if (comment.user_id !== userId) {
      return res.status(403).json({ error: "not your comment" });
    }
    await prisma.community_comment.update({
      where: { id: comment.id },
      data: { deleted_at: new Date() },
    });
    res.json({ ok: true });
  },
);

/** POST /api/mobile/community/posts/:id/like — idempotent */
router.post("/community/posts/:id/like", requireMobileAuth, async (req, res) => {
  const userId = req.mobileUser!.sub;
  const post = await prisma.community_post.findFirst({
    where: { id: String(req.params.id), deleted_at: null },
    select: { id: true },
  });
  if (post == null) return res.status(404).json({ error: "post not found" });
  // Track whether this call actually added a like. The endpoint is idempotent,
  // so without this a repeat POST — or an unlike/relike cycle — would notify the
  // author again every time.
  let newlyLiked = false;
  try {
    await prisma.community_post_like.create({
      data: { post_id: post.id, user_id: userId },
    });
    newlyLiked = true;
  } catch (e) {
    if (e instanceof PrismaClientKnownRequestError && e.code === "P2002") {
      /* already liked — fall through */
    } else {
      throw e;
    }
  }
  const likeCount = await prisma.community_post_like.count({
    where: { post_id: post.id },
  });
  const likedPost = newlyLiked
    ? await prisma.community_post.findUnique({
        where: { id: post.id },
        select: { user_id: true, title: true },
      })
    : null;
  if (likedPost != null) {
    await notify({
      userId: likedPost.user_id,
      actorUserId: userId,
      type: "post_like",
      targetType: "post",
      targetId: post.id,
      title: likedPost.title,
    });
  }
  res.json({ liked: true, likeCount });
});

/** DELETE /api/mobile/community/posts/:id/like — idempotent */
router.delete(
  "/community/posts/:id/like",
  requireMobileAuth,
  async (req, res) => {
    const userId = req.mobileUser!.sub;
    await prisma.community_post_like.deleteMany({
      where: { post_id: String(req.params.id), user_id: userId },
    });
    const likeCount = await prisma.community_post_like.count({
      where: { post_id: String(req.params.id) },
    });
    res.json({ liked: false, likeCount });
  },
);

/** POST /api/mobile/community/comments/:id/like — idempotent */
router.post(
  "/community/comments/:id/like",
  requireMobileAuth,
  async (req, res) => {
    const userId = req.mobileUser!.sub;
    const comment = await prisma.community_comment.findFirst({
      where: { id: String(req.params.id), deleted_at: null },
      select: { id: true },
    });
    if (comment == null)
      return res.status(404).json({ error: "comment not found" });
    let newlyLiked = false;
    try {
      await prisma.community_comment_like.create({
        data: { comment_id: comment.id, user_id: userId },
      });
      newlyLiked = true;
    } catch (e) {
      if (e instanceof PrismaClientKnownRequestError && e.code === "P2002") {
        /* already liked — fall through */
      } else {
        throw e;
      }
    }
    const likeCount = await prisma.community_comment_like.count({
      where: { comment_id: comment.id },
    });
    const likedComment = newlyLiked
      ? await prisma.community_comment.findUnique({
          where: { id: comment.id },
          select: { user_id: true, body: true, post_id: true },
        })
      : null;
    if (likedComment != null) {
      await notify({
        userId: likedComment.user_id,
        actorUserId: userId,
        type: "comment_like",
        targetType: "post",
        targetId: likedComment.post_id,
        preview: likedComment.body,
      });
    }
    res.json({ liked: true, likeCount });
  },
);

/** DELETE /api/mobile/community/comments/:id/like — idempotent */
router.delete(
  "/community/comments/:id/like",
  requireMobileAuth,
  async (req, res) => {
    const userId = req.mobileUser!.sub;
    await prisma.community_comment_like.deleteMany({
      where: { comment_id: String(req.params.id), user_id: userId },
    });
    const likeCount = await prisma.community_comment_like.count({
      where: { comment_id: String(req.params.id) },
    });
    res.json({ liked: false, likeCount });
  },
);

/* ================================================================== *
 * AI chatbot (마이오닥 AI) — RAG proxy                                *
 *                                                                    *
 * Faithful TypeScript port of the prototype's api/chat.php. Design    *
 * rationale (RAG, not fine-tuning): the medical Q&A corpus is small,  *
 * changes as clinicians review it, and must be auditable ("답변의     *
 * 근거" 배지). Retrieval-augmented generation lets us swap the corpus  *
 * (src/assets/chat/qa_index.json) without retraining, keep the model  *
 * grounded on reviewed text, and cite the exact source item ids —     *
 * none of which a fine-tuned model would give us.                     *
 *                                                                    *
 * The endpoint keeps the API key server-side, enforces per-user +     *
 * global daily caps (cost safety), pre-filters emergency symptoms,    *
 * and logs conversations for the quality-improvement loop. All file   *
 * writes are best-effort so a counter/log failure never blocks a      *
 * reply.                                                              *
 * ================================================================== */

/** 환경변수에서 양수 하나. 없거나 이상하면 기본값. 한도를 코드에 박아
 *  두면 숫자 하나 바꾸는 데 배포가 필요하다 - 베타 중에는 실제 사용량을
 *  보며 며칠에 한 번씩 조절하게 된다. */
function envInt(name: string, fallback: number): number {
  const n = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** 저장소 루트. dist/routes/mobile.js 에서 두 단계 위다.
 *  ts-node 로 src 에서 돌 때도 src/routes 기준이라 같은 곳을 가리킨다. */
const APP_ROOT = path.join(__dirname, "..", "..");

const CHAT_CONFIG = {
  model: process.env.CHAT_MODEL || "gemini-3.1-flash-lite",
  embeddingModel: process.env.CHAT_EMBEDDING_MODEL || "gemini-embedding-001",
  /** 검색 보강 2차 호출. 기본은 끔.
   *
   *  무료 등급에서는 검색 도구에 할당량이 없어 이 호출이 늘 실패하고, 그때는
   *  1차 답변을 그대로 쓴다. 즉 켜 두면 질문마다 실패할 호출을 한 번 더 쏘는
   *  셈이라 처리 가능한 질문 수가 절반이 된다. 유료 등급으로 올리면
   *  CHAT_SEARCH_FALLBACK=true 로 켠다. */
  searchFallback: ["true", "1"].includes(
    (process.env.CHAT_SEARCH_FALLBACK ?? "false").toLowerCase(),
  ),
  ragTopK: 8,
  /** 로그인한 사람 하루 몫. */
  perUserDailyLimit: envInt("CHAT_USER_DAILY_LIMIT", 10),
  /** 로그인하지 않은 사람 하루 몫(IP 기준). 맛보기라 짧게 둔다. */
  perGuestDailyLimit: envInt("CHAT_GUEST_DAILY_LIMIT", 3),
  /** 전체 하루 몫. 모델의 무료 일일 요청 수보다 낮게 잡아야 한다 - 우리가
   *  먼저 막지 않으면 구글 쪽에서 막히고, 그때는 사용자에게 '한도를 다
   *  썼다'가 아니라 '답변을 가져오지 못했다'가 나간다. */
  totalDailyLimit: envInt("CHAT_TOTAL_DAILY_LIMIT", 500),
  maxInputChars: 500,
  maxOutputTokens: 1400,
  maxHistoryTurns: 6,
  /** 사용량·대화 로그를 두는 곳.
   *
   *  실행 위치(process.cwd())를 기준으로 삼으면 안 된다. systemd 에
   *  WorkingDirectory 가 비어 있으면 서비스가 어느 폴더에서 도는지 정해지지
   *  않아, 엉뚱한 경로에 쓰려다 실패한다. 그 실패는 조용히 삼켜져서(아래
   *  catch) 사용량이 세어지지 않고 하루 한도가 걸리지 않는다 - 돈이 그대로
   *  나간다. 컴파일된 파일 위치를 기준으로 앱 루트를 잡는다. */
  dataDir: process.env.CHAT_DATA_DIR || path.join(APP_ROOT, "data", "chat"),
} as const;

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const CHAT_MOCK_MODE = !GEMINI_API_KEY;

type ChatMode =
  | "qa"
  | "general"
  | "consult"
  | "emergency"
  | "limited"
  | "error";

type ChatSource = { title: string; url: string };

type ChatResponse = {
  mode: ChatMode;
  answer: string;
  refs: string[];
  suggestions: string[];
  sources: ChatSource[];
};

/** Fixed emergency guidance — mirrors chat.php's $EMERGENCY_ANSWER. */
const EMERGENCY_ANSWER =
  "말씀하신 증상은 빠른 진료가 필요할 수 있는 신호예요.\n\n" +
  "갑작스러운 시력 저하, 심한 눈 통증, 눈앞이 번쩍이는 증상, 날파리가 갑자기 많아지는 증상, " +
  "커튼을 친 것처럼 시야가 가려지는 증상은 망막 등에 문제가 생겼을 가능성이 있어 " +
  "지체하지 말고 안과 진료를 받아보셔야 합니다.\n\n" +
  "지금 증상이 있다면 이 채팅으로 시간을 보내지 마시고, 가까운 안과 또는 응급실에 바로 문의해 주세요.";

/** Conservative emergency pre-filter — same keyword lists as chat.php. */
function isEmergencyText(q: string): boolean {
  const standalone = [
    "광시증",
    "번쩍임",
    "번쩍거려",
    "번쩍번쩍",
    "커튼처럼",
    "커튼을 친",
    "피가 나",
    "찔렀",
    "찔려",
  ];
  for (const kw of standalone) {
    if (q.includes(kw)) return true;
  }
  const trigger = ["갑자기", "급격히", "심하게", "심한"];
  const symptom = [
    "안 보",
    "안보여",
    "안 보여",
    "시력",
    "아파",
    "아프",
    "통증",
    "흐려",
    "번쩍",
    "날파리",
    "비문증",
  ];
  for (const t of trigger) {
    if (!q.includes(t)) continue;
    for (const s of symptom) {
      if (q.includes(s)) return true;
    }
  }
  return false;
}

/** Resolve a chat asset that lives under src/assets/chat. tsc does not
 *  copy non-.ts files into dist/, so we probe both the compiled layout
 *  (dist/assets/chat when running from dist/routes) and the source tree
 *  (src/assets/chat) as a fallback. */
function resolveChatAsset(filename: string): string | null {
  const candidates = [
    path.join(__dirname, "..", "assets", "chat", filename),
    path.join(__dirname, "..", "..", "assets", "chat", filename),
    path.join(__dirname, "..", "..", "src", "assets", "chat", filename),
    path.join(process.cwd(), "dist", "assets", "chat", filename),
    path.join(process.cwd(), "src", "assets", "chat", filename),
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {
      /* ignore and try next */
    }
  }
  return null;
}

type QaIndexItem = { id: string; q: string; text: string; vec: number[] };
type QaIndex = { embedding_model?: string; dim?: number; items: QaIndexItem[] };

let qaIndexCache: QaIndex | null | undefined; // undefined = not loaded yet
let promptBaseCache: string | null | undefined;

function loadQaIndex(): QaIndex | null {
  if (qaIndexCache !== undefined) return qaIndexCache;
  const p = resolveChatAsset("qa_index.json");
  if (p == null) {
    qaIndexCache = null;
    return null;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as QaIndex;
    qaIndexCache = Array.isArray(parsed.items) ? parsed : null;
  } catch {
    qaIndexCache = null;
  }
  return qaIndexCache;
}

function loadPromptBase(): string | null {
  if (promptBaseCache !== undefined) return promptBaseCache;
  const p = resolveChatAsset("prompt_base.txt");
  if (p == null) {
    promptBaseCache = null;
    return null;
  }
  try {
    promptBaseCache = fs.readFileSync(p, "utf8");
  } catch {
    promptBaseCache = null;
  }
  return promptBaseCache;
}

/** Gemini REST call over global fetch (Node 18+). Returns decoded body. */
async function geminiHttp(
  model: string,
  method: string,
  payload: unknown,
): Promise<{ data: any | null; httpCode: number; err: string | null; ms: number }> {
  const t0 = Date.now();
  const url =
    "https://generativelanguage.googleapis.com/v1beta/models/" +
    encodeURIComponent(model) +
    ":" +
    method;
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": GEMINI_API_KEY,
      },
      body: JSON.stringify(payload),
    });
    const ms = Date.now() - t0;
    let data: any = null;
    try {
      data = await resp.json();
    } catch {
      data = null;
    }
    return { data, httpCode: resp.status, err: null, ms };
  } catch (e) {
    return {
      data: null,
      httpCode: 0,
      err: e instanceof Error ? e.message : String(e),
      ms: Date.now() - t0,
    };
  }
}

/**
 * RAG retrieval: embed the question and pick the top-k Q&A items by
 * cosine similarity. Falls back to all items on any embedding failure
 * (identical behaviour to chat.php's retrieveItems).
 */
async function retrieveItems(
  question: string,
  index: QaIndex,
): Promise<{ items: QaIndexItem[]; ids: string[]; fallback: boolean }> {
  const items = index.items ?? [];
  const all = { items, ids: ["*all*"], fallback: true };
  if (items.length === 0) return all;

  const { data, httpCode } = await geminiHttp(
    CHAT_CONFIG.embeddingModel,
    "embedContent",
    {
      content: { parts: [{ text: question }] },
      taskType: "RETRIEVAL_QUERY",
      outputDimensionality: index.dim ?? 768,
    },
  );
  const qv: unknown = data?.embedding?.values;
  if (httpCode !== 200 || !Array.isArray(qv)) return all;
  const queryVec = qv as number[];

  // Reduced-dimensionality embeddings are not unit-normalised, so we
  // normalise the query vector here (item vectors are normalised at
  // build time).
  const norm =
    Math.sqrt(queryVec.reduce((acc, v) => acc + v * v, 0)) || 1.0;

  const scored = items.map((it, i) => {
    let dot = 0;
    const vec = it.vec;
    for (let j = 0; j < vec.length; j++) dot += vec[j] * (queryVec[j] ?? 0);
    return { i, score: dot / norm };
  });
  scored.sort((a, b) => b.score - a.score);
  const topK = scored.slice(0, Math.max(1, CHAT_CONFIG.ragTopK));

  return {
    items: topK.map((s) => items[s.i]),
    ids: topK.map((s) => `${items[s.i].id}:${s.score.toFixed(3)}`),
    fallback: false,
  };
}

type GeminiTurn = { role: "user" | "model"; parts: { text: string }[] };

/**
 * generateContent call + JSON parse. When withSearch is true the Google
 * search grounding tool is enabled (paid tier only). Mirrors
 * chat.php's callGemini.
 */
/** 요금·한도 때문에 막힌 것인지. 기다려서 풀리는 문제가 아니라 사람이
 *  손을 대야 하는 것이라, 사용자 안내도 서버 로그 수준도 달라야 한다. */
export function isBillingError(err: string | null): boolean {
  if (err == null) return false;
  const m = err.toLowerCase();
  return (
    m.includes("credit") ||
    m.includes("quota") ||
    m.includes("billing") ||
    m.includes("resource_exhausted")
  );
}

async function callGemini(
  systemPrompt: string,
  contents: GeminiTurn[],
  withSearch: boolean,
): Promise<{
  out: any | null;
  sources: ChatSource[];
  tokIn: number;
  tokOut: number;
  ms: number;
  err: string | null;
  errType: "network" | "api" | "parse" | null;
}> {
  const payload: any = {
    systemInstruction: { parts: [{ text: systemPrompt }] },
    contents,
    generationConfig: {
      temperature: 0.3,
      maxOutputTokens: CHAT_CONFIG.maxOutputTokens,
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          mode: {
            type: "STRING",
            enum: ["qa", "general", "consult", "emergency"],
          },
          answer: { type: "STRING" },
          refs: { type: "ARRAY", items: { type: "STRING" } },
          suggestions: { type: "ARRAY", items: { type: "STRING" } },
        },
        required: ["mode", "answer"],
      },
    },
  };
  if (withSearch) {
    payload.tools = [{ google_search: {} }];
  }

  const ret: {
    out: any | null;
    sources: ChatSource[];
    tokIn: number;
    tokOut: number;
    ms: number;
    err: string | null;
    errType: "network" | "api" | "parse" | null;
  } = { out: null, sources: [], tokIn: 0, tokOut: 0, ms: 0, err: null, errType: null };

  const { data, httpCode, err, ms } = await geminiHttp(
    CHAT_CONFIG.model,
    "generateContent",
    payload,
  );
  ret.ms = ms;

  if (data === null) {
    ret.err = "fetch: " + (err ?? "no response");
    ret.errType = "network";
    return ret;
  }
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (httpCode !== 200 || typeof text !== "string") {
    ret.err = data?.error?.message ?? "HTTP " + httpCode;
    ret.errType = "api";
    return ret;
  }

  ret.tokIn = data?.usageMetadata?.promptTokenCount ?? 0;
  ret.tokOut = data?.usageMetadata?.candidatesTokenCount ?? 0;

  // Collect grounding sources (max 3, dedupe by uri).
  const chunks: any[] =
    data?.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
  const seen = new Set<string>();
  for (const c of chunks) {
    const uri: string = c?.web?.uri ?? "";
    if (uri === "" || seen.has(uri) || seen.size >= 3) continue;
    seen.add(uri);
    ret.sources.push({ title: c?.web?.title ?? uri, url: uri });
  }

  // Parse model JSON — strip code fences on retry.
  let out: any = null;
  try {
    out = JSON.parse(text);
  } catch {
    const stripped = text.replace(/^```(json)?|```$/gm, "").trim();
    try {
      out = JSON.parse(stripped);
    } catch {
      out = null;
    }
  }
  if (out == null || typeof out !== "object" || out.answer == null) {
    ret.err = "json_parse: " + text.slice(0, 300);
    ret.errType = "parse";
    return ret;
  }
  ret.out = out;
  return ret;
}

/** 하루 사용량 한도. 계정별(또는 손님은 IP별) + 전체, 파일에 센다
 *  (usage-YYYY-MM-DD.json). 파일이 말썽이면 "ok" 를 돌려준다 - 세는 장치가
 *  고장났다고 답을 막을 이유는 없다.
 *
 *  손님 칸은 계정 칸과 따로 둔다. 한 곳에 섞으면 IP 하나가 계정 하나처럼
 *  세어져, 통신사 NAT 뒤의 여러 사람이 서로의 몫을 까먹는다. */
/** 오늘 날짜(한국 시각). 사용량과 로그를 하루 단위로 가르는 열쇠다.
 *
 *  UTC 로 재면 한국 시각 오전 9시에 초기화된다 - 밤 11시에 한도를 다 쓴
 *  사람이 자정을 넘겨도 풀리지 않아, "내일 다시" 라는 안내가 거짓이 된다. */
function kstToday(): string {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

function checkAndCountUsage(
  today: string,
  key: string,
  kind: "user" | "guest",
): "ok" | "user_limit" | "total_limit" {
  try {
    if (!fs.existsSync(CHAT_CONFIG.dataDir)) {
      fs.mkdirSync(CHAT_CONFIG.dataDir, { recursive: true });
    }
    const file = path.join(CHAT_CONFIG.dataDir, `usage-${today}.json`);
    let data: {
      total: number;
      users: Record<string, number>;
      guests: Record<string, number>;
    } = { total: 0, users: {}, guests: {} };
    if (fs.existsSync(file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
        if (parsed && typeof parsed === "object") {
          data = {
            total: Number(parsed.total) || 0,
            users:
              parsed.users && typeof parsed.users === "object"
                ? parsed.users
                : {},
            // 손님 칸은 나중에 생겼다. 예전 파일에는 없으므로 비워서 연다.
            guests:
              parsed.guests && typeof parsed.guests === "object"
                ? parsed.guests
                : {},
          };
        }
      } catch {
        /* corrupt file — start fresh */
      }
    }
    const bucket = kind === "user" ? data.users : data.guests;
    const limit =
      kind === "user"
        ? CHAT_CONFIG.perUserDailyLimit
        : CHAT_CONFIG.perGuestDailyLimit;
    const count = bucket[key] ?? 0;
    if (data.total >= CHAT_CONFIG.totalDailyLimit) return "total_limit";
    if (count >= limit) return "user_limit";
    data.total += 1;
    bucket[key] = count + 1;
    fs.writeFileSync(file, JSON.stringify(data));
    return "ok";
  } catch (e) {
    // 세지 못하면 한도가 걸리지 않는다. 서비스를 멈추지는 않되(사용자가
    // 디스크 문제로 상담을 못 하는 것도 곤란하다) 조용히 넘기지는 않는다 -
    // 이 줄이 없어서 한도가 풀린 것을 오래 몰랐다.
    console.error("[chat] 사용량 집계 실패 - 하루 한도가 걸리지 않는다:", e);
    return "ok";
  }
}

let chatPrunedOn = "";
/** 하루 한 번, 1년 지난 상담 기록을 지운다(lib/chatRetention). 실패해도 기록은 남긴다. */
function pruneChatFiles(today: string): void {
  if (chatPrunedOn === today) return;
  chatPrunedOn = today;
  try {
    for (const n of expiredChatFiles(fs.readdirSync(CHAT_CONFIG.dataDir), today)) {
      fs.unlinkSync(path.join(CHAT_CONFIG.dataDir, n));
    }
  } catch (e) {
    console.error("[chat] 1년 지난 상담 기록을 지우지 못했다:", e);
  }
}

/** Append a jsonl conversation log line (best-effort). */
function chatLogLine(entry: Record<string, unknown>): void {
  try {
    if (!fs.existsSync(CHAT_CONFIG.dataDir)) {
      fs.mkdirSync(CHAT_CONFIG.dataDir, { recursive: true });
    }
    const today = kstToday();
    pruneChatFiles(today);
    const file = path.join(CHAT_CONFIG.dataDir, `chat-${today}.jsonl`);
    fs.appendFileSync(file, JSON.stringify(entry) + "\n");
  } catch {
    /* logging must never break a reply */
  }
}

/** Mock response (no API key) — lets the app UI work without a key.
 *  Mirrors chat.php's mockAnswer. */
function mockAnswer(q: string): ChatResponse {
  if (q.includes("아트로핀")) {
    return {
      mode: "qa",
      answer:
        "저농도 아트로핀 점안 후 눈부심은 흔히 나타나는 반응으로, 대부분 수 주 안에 적응됩니다.\n\n안약이 동공을 평소보다 크게 만들어 눈에 빛이 많이 들어오기 때문이에요. 외출할 때 모자나 선글라스를 쓰면 도움이 되고, 안약을 임의로 중단하지는 마세요.\n\n다만 눈부심이 심해 일상생활이 어렵거나 눈 통증·충혈이 함께 있다면 진료가 필요합니다.",
      refs: ["atropine-02"],
      suggestions: [
        "아트로핀은 언제까지 넣어야 하나요?",
        "안약 넣는 걸 하루 잊었으면 어떻게 하나요?",
        "아트로핀 농도는 어떻게 정해지나요?",
      ],
      sources: [],
    };
  }
  if (q.includes("드림렌즈")) {
    return {
      mode: "qa",
      answer:
        "드림렌즈(각막굴절교정렌즈)는 자는 동안 착용해 각막 모양을 살짝 눌러주는 렌즈로, 낮 동안 안경 없이 지낼 수 있게 해주고 근시 진행을 늦추는 효과가 있습니다.\n\n보통 매일 밤 6~8시간 이상 착용해야 효과가 유지됩니다. 착용을 중단하면 각막은 원래 모양으로 돌아옵니다.",
      refs: ["orthok-01"],
      suggestions: [
        "드림렌즈는 몇 살부터 할 수 있나요?",
        "드림렌즈 관리는 어떻게 하나요?",
        "드림렌즈 끼다 눈이 충혈되면 어떡하죠?",
      ],
      sources: [],
    };
  }
  return {
    mode: "general",
    answer:
      "(목업 모드) 실제 배포 시에는 이 자리에 AI가 감수 자료를 근거로 생성한 답변이 표시됩니다.\n\n지금은 API 키 없이 화면 흐름을 확인하는 시연 모드입니다.",
    refs: [],
    suggestions: [
      "아트로핀 넣고 눈부셔하는데 괜찮은가요?",
      "드림렌즈는 어떤 원리인가요?",
      "야외활동은 하루 얼마나 해야 하나요?",
    ],
    sources: [],
  };
}

const chatSchema = zod.object({
  question: zod.string(),
  history: zod
    .array(
      zod.object({
        role: zod.enum(["user", "model"]),
        text: zod.string(),
      }),
    )
    .optional(),
});

router.post(
  "/chat",
  // 로그인은 선택이다. 가입 전에 몇 번 물어볼 수 있어야 이 기능이 무엇인지
  // 알고 가입한다. 대신 손님 몫은 짧게 두고(IP 기준) 계정 몫과 칸을 나눠,
  // 손님이 많이 몰려도 로그인한 사람의 몫을 까먹지 않게 한다.
  optionalMobileAuth,
  validateRequestBody(chatSchema),
  async (req, res) => {
    const userId = req.mobileUser?.sub ?? null;
    // IP 는 약한 기준이다 - 통신사 NAT 뒤에서는 여럿이 한 IP 를 쓰고,
    // 모바일은 IP 가 자주 바뀌어 우회도 쉽다. 완전한 방어가 아니라
    // 지나가다 장난치는 것을 막는 장치로 둔다. (trust proxy=1 이라
    // req.ip 는 nginx 가 아니라 실제 요청자다.)
    const quotaKey = userId ?? `ip:${req.ip ?? "unknown"}`;
    const quotaKind: "user" | "guest" = userId ? "user" : "guest";
    const body = req.body as zod.infer<typeof chatSchema>;
    const today = kstToday();

    const reply = (r: Partial<ChatResponse> & { mode: ChatMode; answer: string }) =>
      res.json({
        mode: r.mode,
        answer: r.answer,
        refs: r.refs ?? [],
        suggestions: r.suggestions ?? [],
        sources: r.sources ?? [],
      } satisfies ChatResponse);

    // ── Question validation ──────────────────────────────────────────
    const question = body.question.trim();
    if (question === "") {
      return reply({ mode: "error", answer: "질문을 입력해 주세요." });
    }
    if (question.length > CHAT_CONFIG.maxInputChars) {
      return reply({
        mode: "error",
        answer:
          "질문이 너무 깁니다. " +
          CHAT_CONFIG.maxInputChars +
          "자 이내로 나누어 질문해 주세요.",
      });
    }

    // ── Per-user / global daily cap ─────────────────────────────────
    const usage = checkAndCountUsage(today, quotaKey, quotaKind);
    if (usage === "user_limit") {
      return reply({
        mode: "limited",
        // 손님에게는 내일까지 기다리라고 할 이유가 없다. 지금 할 수 있는
        // 일(로그인)을 알려주는 편이 맞다.
        answer: userId
          ? "오늘 이용 가능한 질문 횟수를 모두 사용하셨어요. 내일 다시 이용해 주세요. 급한 증상이 있다면 가까운 안과에 문의해 주세요."
          : "둘러보기로 물어볼 수 있는 횟수를 모두 사용하셨어요. 로그인하시면 더 많이 질문하실 수 있습니다. 급한 증상이 있다면 가까운 안과에 문의해 주세요.",
      });
    }
    if (usage === "total_limit") {
      return reply({
        mode: "limited",
        answer:
          "오늘 상담량이 많아 잠시 쉬어갑니다. 내일 다시 이용해 주세요. 급한 증상이 있다면 가까운 안과에 문의해 주세요.",
      });
    }

    // ── Emergency keyword pre-filter (before any LLM call) ──────────
    if (isEmergencyText(question)) {
      chatLogLine({
        ts: new Date().toISOString(),
        user: userId ?? quotaKey,
        guest: userId === null,
        mode: "emergency",
        filter: "keyword",
        q: question,
      });
      return reply({
        mode: "emergency",
        answer: EMERGENCY_ANSWER,
        refs: [],
        suggestions: [],
        sources: [],
      });
    }

    // ── Mock mode (no API key) — keeps the UI working without a key ──
    if (CHAT_MOCK_MODE) {
      return reply(mockAnswer(question));
    }

    // ── RAG: build systemInstruction from top-k reviewed items ──────
    const index = loadQaIndex();
    const promptBase = loadPromptBase();
    if (index == null || promptBase == null) {
      return reply({
        mode: "error",
        answer: "지금은 답변을 만들 수 없어요. 잠시 후 다시 시도해 주세요.",
      });
    }
    const rag = await retrieveItems(question, index);
    const systemPrompt =
      promptBase +
      "\n\n# 감수 자료 발췌 (질문 관련 상위 문항)\n\n" +
      rag.items.map((it) => it.text).join("\n\n---\n\n");

    // ── Build conversation contents (recent history + question) ─────
    const history = Array.isArray(body.history) ? body.history : [];
    const trimmed = history.slice(-(CHAT_CONFIG.maxHistoryTurns * 2));
    const contents: GeminiTurn[] = [];
    for (const turn of trimmed) {
      const role = turn.role === "model" ? "model" : "user";
      const text = turn.text.trim().slice(0, 2000);
      if (text === "") continue;
      contents.push({ role, parts: [{ text }] });
    }
    contents.push({ role: "user", parts: [{ text: question }] });

    // ── First pass: reviewed-corpus grounded ────────────────────────
    const r = await callGemini(systemPrompt, contents, false);
    if (r.err !== null) {
      chatLogLine({
        ts: new Date().toISOString(),
        user: userId ?? quotaKey,
        guest: userId === null,
        mode: "error",
        q: question,
        err: r.err.slice(0, 300),
        ms: r.ms,
      });
      if (isBillingError(r.err)) {
        console.error("[chat] 요금·한도로 막혔다. 결제를 확인해라:", r.err.slice(0, 200));
      }
      // 요금·한도로 막힌 것은 '잠시 후 다시'가 거짓말이다. 기다려도 풀리지
      // 않고 운영자가 손을 대야 한다. 2026-09-29 에 크레딧이 소진됐을 때,
      // 모든 실패가 같은 문구로 나가는 바람에 원인을 찾는 데 오래 걸렸다.
      const billing = isBillingError(r.err);
      return reply({
        mode: billing ? "limited" : "error",
        answer: billing
          ? "AI 상담이 일시 중단되었습니다. 운영자가 확인 중이니 잠시 뒤 다시 찾아 주세요."
          : r.errType === "network"
            ? "AI 서버와 연결하지 못했어요. 잠시 후 다시 시도해 주세요."
            : r.errType === "parse"
              ? "답변 생성 중 문제가 있었어요. 질문을 조금 바꿔 다시 시도해 주세요."
              : "지금은 답변을 만들 수 없어요. 잠시 후 다시 시도해 주세요.",
      });
    }

    let out = r.out;
    let mode: ChatMode = ["qa", "general", "consult", "emergency"].includes(
      out.mode,
    )
      ? out.mode
      : "general";
    let sources: ChatSource[] = [];
    let searchUsed = false;
    let tokIn = r.tokIn;
    let tokOut = r.tokOut;
    let ms = r.ms;

    // ── Second pass: Google search grounding for out-of-corpus qs ───
    // On the free tier the search tool has no quota and fails; we then
    // keep the first-pass answer. Skips gracefully on any failure.
    if (mode === "general" && CHAT_CONFIG.searchFallback) {
      const r2 = await callGemini(systemPrompt, contents, true);
      if (r2.err === null && String(r2.out?.answer ?? "").trim() !== "") {
        const m2 = r2.out.mode ?? "general";
        if (["general", "consult", "emergency"].includes(m2)) {
          out = r2.out;
          mode = m2;
          sources = r2.sources;
          searchUsed = true;
          tokIn += r2.tokIn;
          tokOut += r2.tokOut;
          ms += r2.ms;
        }
      }
    }

    let answer = String(out.answer).trim();
    const refs = Array.isArray(out.refs)
      ? out.refs.map((x: unknown) => String(x)).filter((x: string) => x !== "")
      : [];
    let suggestions = Array.isArray(out.suggestions)
      ? out.suggestions
          .map((x: unknown) => String(x))
          .filter((x: string) => x !== "")
          .slice(0, 3)
      : [];

    // Emergency mode always overrides the model answer (safety double-up).
    if (mode === "emergency") {
      answer = EMERGENCY_ANSWER;
      suggestions = [];
      sources = [];
    }

    // 검색을 거치지 않은 답은 출처가 비어 온다. 답의 근거인 감수 문항의 출처를
    // 단다 - 모델이 가리킨 문항(refs), 없으면 찾아 넣은 상위 문항.
    // 건강 정보에 출처가 안 보이면 Apple 이 반려한다(1.4.1).
    if (sources.length === 0 && mode !== "emergency") {
      const cited = index.items.filter((it) => refs.includes(it.id));
      const basis = cited.length > 0 ? cited : rag.fallback ? [] : rag.items;
      sources = citationsOf(basis.map((it) => it.text).join("\n")).slice(0, 3);
    }
    answer = stripReviewNotes(answer);

    chatLogLine({
      ts: new Date().toISOString(),
      user: userId ?? quotaKey,
      guest: userId === null,
      // 이 대화의 몇 번째 질문인지. 한 번 묻고 끝내는지 이어서 파고드는지는
      // 이 값 없이는 알 수 없다 - 로그가 질문 단위라 대화가 흩어져 보인다.
      turn: Math.floor(trimmed.length / 2) + 1,
      mode,
      q: question,
      a: answer.slice(0, 800),
      refs,
      rag: rag.ids,
      rag_fallback: rag.fallback,
      search: searchUsed,
      tok_in: tokIn,
      tok_out: tokOut,
      ms,
    });

    return reply({ mode, answer, refs, suggestions, sources });
  },
);

/* ================================================================== *
 * Expert columns (전문가 칼럼)                                        *
 *                                                                    *
 * Served from the expert_column table (admin CRUD in routes/column.ts). *
 * The reviewed Q&A docs under src/assets/chat/columns/*.md seed it    *
 * once; scripts/import-naver-cafe.ts brings in the cafe articles.     *
 * ================================================================== */

type ColumnListItem = {
  id: string;
  title: string;
  /** 목록 카드용 짧은 제목. 없으면 화면이 title 로 떨어진다. */
  shortTitle: string | null;
  excerpt: string;
  category: string;
  author: string;
  authorRole: string;
  thumbnailEmoji: string;
  likeCount: number;
  commentCount: number;
  publishedAt: string;
};

type ColumnDetail = {
  id: string;
  title: string;
  body: string;
  category: string;
  author: string;
  authorRole: string;
  likeCount: number;
  commentCount: number;
  publishedAt: string;
};

// Presentation metadata per topic (order defines the feed order).
const COLUMN_TOPIC_META: {
  file: string;
  id: string;
  emoji: string;
}[] = [
  { file: "01_atropine.md", id: "atropine", emoji: "💧" },
  { file: "02_orthok.md", id: "orthok", emoji: "🌙" },
  { file: "03_myopia_lenses.md", id: "myopia_lenses", emoji: "👓" },
  { file: "04_lifestyle.md", id: "lifestyle", emoji: "☀️" },
  { file: "05_basics.md", id: "basics", emoji: "👁️" },
  { file: "06_checkup.md", id: "checkup", emoji: "📏" },
  { file: "07_emergency.md", id: "emergency", emoji: "🚨" },
];

type SeedColumn = ColumnDetail & { excerpt: string; thumbnailEmoji: string };

let seedColumnsCache: SeedColumn[] | undefined;

/** Parse the reviewed Q&A markdown docs into seed columns. */
function loadSeedColumns(): SeedColumn[] {
  if (seedColumnsCache !== undefined) return seedColumnsCache;
  const columns: SeedColumn[] = [];
  for (const meta of COLUMN_TOPIC_META) {
    const p = resolveChatAsset(path.join("columns", meta.file));
    if (p == null) continue;
    let raw: string;
    try {
      raw = fs.readFileSync(p, "utf8");
    } catch {
      continue;
    }
    // Split YAML-ish frontmatter (--- ... ---) from the body.
    let title = meta.id;
    let updated = "2026-07-05";
    let body = raw;
    const fm = raw.match(/^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/);
    if (fm) {
      const front = fm[1];
      body = fm[2].trim();
      const titleMatch = front.match(/^title:\s*(.+)$/m);
      if (titleMatch) title = titleMatch[1].trim();
      const updatedMatch = front.match(/^updated:\s*(.+)$/m);
      if (updatedMatch) updated = updatedMatch[1].trim();
    }
    // 제목 앞의 [atropine-01] 같은 번호는 원고를 감수할 때 서로 가리키려고
    // 붙인 것이지 독자에게 보일 것이 아니다. 앱에서는 질문마다 대괄호 번호가
    // 먼저 읽혀서 안내문이 아니라 내부 문서처럼 보인다.
    body = body.replace(/^(#{1,6}\s*)\[[a-z0-9_-]+\]\s*/gim, "$1");

    // Excerpt: first non-heading, non-note paragraph, trimmed to ~120 chars.
    const firstPara =
      body
        .split(/\n{2,}/)
        .map((s) => s.trim())
        .find((s) => s !== "" && !s.startsWith("#") && !s.startsWith("*")) ??
      "";
    const excerpt =
      firstPara.length > 120 ? firstPara.slice(0, 120) + "…" : firstPara;
    const publishedAt = new Date(updated + "T00:00:00.000Z").toISOString();
    columns.push({
      id: meta.id,
      title,
      body,
      excerpt,
      category: meta.id,
      author: "마이오닥 의료진",
      authorRole: "안과 감수",
      thumbnailEmoji: meta.emoji,
      likeCount: 0,
      commentCount: 0,
      publishedAt,
    });
  }
  seedColumnsCache = columns;
  return columns;
}

/** GET /api/mobile/banners?placement=home — public.
 *  Active banners (within their start/end window, if set) for a placement,
 *  admin-managed via /banner (siteAdminRequired). */
router.get("/banners", async (req, res) => {
  const placement =
    typeof req.query.placement === "string" && req.query.placement.trim() !== ""
      ? req.query.placement.trim()
      : "home";
  // 커뮤니티 배너를 전체 폭으로 그릴 줄 아는 앱은 wide=1 을 붙인다(myodoc #228).
  // 그 전 앱은 모든 배너를 64px 썸네일 카드로 그려 가로 그림이 깨져 보이므로,
  // 운영자가 '작은 카드'로 정한 것만 준다. 자동은 그림 비율을 봐야 알 수 있어
  // 서버가 판단할 수 없다 - 예전 앱에는 보내지 않는다.
  const oldCommunityClient = placement === "community" && req.query.wide !== "1";
  const now = new Date();
  const rows = await prisma.ad_banner.findMany({
    where: {
      placement,
      ...(oldCommunityClient && { layout: "compact" }),
      active: true,
      OR: [{ start_at: null }, { start_at: { lte: now } }],
      AND: [{ OR: [{ end_at: null }, { end_at: { gte: now } }] }],
    },
    orderBy: [{ sort_order: "asc" }],
  });
  res.json({
    items: rows.map((b) => ({
      id: b.id,
      title: b.title,
      subtitle: b.subtitle,
      badgeText: b.badge_text,
      isAd: b.is_ad,
      layout: b.layout,
      imageUrl: b.image_url,
      linkUrl: b.link_url,
    })),
  });
});

/**
 * 시드 원고를 DB 에 한 번 넣는다. 시드 slug 가 하나도 없을 때만 - 관리자가
 * 시드 칼럼 하나를 지웠다고 재시작마다 되살아나면 안 되고, 카페에서 옮긴 글이
 * 먼저 들어가 있다고 시드를 건너뛰어도 안 된다.
 * ponytail: 시드 7편을 모두 지우면 재시작 뒤 다시 들어간다. 그럴 일이 생기면
 * 지우지 말고 published=false 로 내리거나, 넣었다는 기록을 따로 남긴다.
 */
let seedColumnsImported = false;
async function ensureSeedColumns(): Promise<void> {
  if (seedColumnsImported) return;
  const seeds = loadSeedColumns();
  const present = await prisma.expert_column.count({
    where: { slug: { in: seeds.map((s) => s.id) } },
  });
  if (present === 0) {
    await prisma.expert_column.createMany({
      data: seeds.map((s) => ({
        slug: s.id,
        title: s.title,
        body: s.body,
        category: s.category,
        author: s.author,
        author_role: s.authorRole,
        thumbnail_emoji: s.thumbnailEmoji,
        published_at: new Date(s.publishedAt),
      })),
      skipDuplicates: true,
    });
  }
  seedColumnsImported = true;
}

/** 첫 본문 문단 ~120자. 제목·*참고·이미지·인용·표 줄은 건너뛴다.
 *  **굵게** 로 시작하는 문단은 본문이다 - 카페에서 옮긴 글에 흔하다. */
function excerptOf(body: string): string {
  const firstPara = (
    body
      .split(/\n{2,}/)
      .map((x) => x.trim())
      .find((x) => x !== "" && !/^([#!>|]|\*(?!\*))/.test(x)) ?? ""
  ).replace(/\*\*/g, "");
  return firstPara.length > 120 ? firstPara.slice(0, 120) + "…" : firstPara;
}

// 공개 API 의 칼럼 id 는 slug 다. 시드 시절 주소(/columns/orthok)가 웹에
// 색인돼 있고, 검색도 slug 로 연결한다.

/** GET /api/mobile/columns?category=&cursor=&pageSize= — public. */
router.get("/columns", async (req, res) => {
  await ensureSeedColumns();
  const category =
    typeof req.query.category === "string" && req.query.category.trim() !== ""
      ? req.query.category.trim()
      : null;
  const pageSize = Math.min(
    Math.max(Number.parseInt(String(req.query.pageSize ?? "20"), 10) || 20, 1),
    50,
  );

  // ponytail: 전부 읽어 자른다. 칼럼이 수백 편이 되면 keyset 쿼리로.
  const all = await prisma.expert_column.findMany({
    where: { published: true, ...(category ? { category } : {}) },
    orderBy: [{ published_at: "desc" }, { id: "asc" }],
  });

  // cursor is the id of the last item returned on the previous page.
  const cursor = typeof req.query.cursor === "string" ? req.query.cursor : null;
  let startIdx = 0;
  if (cursor) {
    const idx = all.findIndex((c) => c.slug === cursor);
    startIdx = idx >= 0 ? idx + 1 : 0;
  }

  const slice = all.slice(startIdx, startIdx + pageSize);
  const nextCursor =
    startIdx + pageSize < all.length && slice.length > 0
      ? slice[slice.length - 1].slug
      : null;

  const items: ColumnListItem[] = slice.map((c) => ({
    id: c.slug,
    title: c.title,
    // 카드에 쓸 짧은 제목. 없으면 화면이 title 로 떨어진다.
    shortTitle: c.short_title,
    excerpt: excerptOf(c.body),
    category: c.category,
    author: c.author,
    authorRole: c.author_role,
    thumbnailEmoji: c.thumbnail_emoji,
    likeCount: 0,
    commentCount: 0,
    publishedAt: c.published_at.toISOString(),
  }));

  res.json({ items, nextCursor });
});

/**
 * 출처 줄이 없는 칼럼(카페에서 옮긴 글)에는 같은 분야 감수 원고의 출처를 단다.
 * 건강 정보에 출처가 안 보이면 Apple 이 반려한다(1.4.1).
 * ponytail: 글마다가 아니라 분야 단위 출처다. 의료진이 글에 *참고:* 줄을
 * 달면 그 글은 자기 출처만 보인다.
 */
function withReferences(body: string, category: string): string {
  const clean = stripReviewNotes(body);
  if (citationsOf(clean).length > 0) return clean;
  const seeds = loadSeedColumns();
  const seed =
    seeds.find((s) => s.category === category) ??
    seeds.find((s) => s.category === "basics");
  // 논문·학회·공공기관을 앞에 둔다. 원고 순서대로면 병원 블로그가 먼저 나오는 분야가 있다.
  const scholarly = (url: string) =>
    /pubmed|ncbi|doi\.org|aao|kdca|nhis|snu|amc|journal|jamanetwork|bmj|nature|iovs/.test(url) ? 0 : 1;
  const refs = seed
    ? citationsOf(seed.body)
        .filter((c) => c.url !== "")
        .sort((a, b) => scholarly(a.url) - scholarly(b.url))
        .slice(0, 5)
    : [];
  if (refs.length === 0) return clean;
  return (
    clean +
    "\n\n### 참고 자료\n\n같은 주제의 의료진 감수 자료에서 모은 참고 문헌입니다.\n\n" +
    // [제목](주소) 로 적는다. 그냥 적은 주소는 앱이 한글 앞에서 끊는다(msdmanuals 의 한글 경로).
    refs.map((c) => `- [${c.title}](${c.url})`).join("\n")
  );
}

/** GET /api/mobile/columns/:id — public. */
router.get("/columns/:id", async (req, res) => {
  await ensureSeedColumns();
  const col = await prisma.expert_column.findFirst({
    where: { slug: String(req.params.id), published: true },
  });
  if (col == null) {
    res.status(404).json({ error: "column not found", code: "not_found" });
    return;
  }
  const detail: ColumnDetail = {
    id: col.slug,
    title: col.title,
    body: withReferences(col.body, col.category),
    category: col.category,
    author: col.author,
    authorRole: col.author_role,
    likeCount: 0,
    commentCount: 0,
    publishedAt: col.published_at.toISOString(),
  };
  res.json(detail);
});

/* ------------------------------------------------------------------ *
 * Facility map (병원 찾기)                                             *
 *                                                                    *
 * GET /api/mobile/facilities?lat=&lng=&radius=                        *
 *                                                                    *
 * Public. Proxies the Kakao Local "keyword" API so we can surface     *
 * ONLY the eye-care facilities the product cares about:               *
 *   - 안과병원   → category "hospital"                                 *
 *   - 안과의원   → category "clinic"                                   *
 *   - 안경점     → category "optical"                                  *
 *                                                                    *
 * The Naver map SDK renders the map on the client; Kakao supplies the *
 * place DATA (Naver's place search is not openly available). The REST *
 * key lives server-side in KAKAO_REST_API_KEY so it is never shipped  *
 * in the app bundle.                                                  *
 * ------------------------------------------------------------------ */

const KAKAO_REST_KEY = process.env.KAKAO_REST_API_KEY ?? "";

type FacilityCategory = "hospital" | "clinic" | "optical";

type FacilityDTO = {
  id: string;
  name: string;
  category: FacilityCategory;
  address: string | null;
  roadAddress: string | null;
  lat: number;
  lng: number;
  phone: string | null;
  distanceKm: number | null;
  placeUrl: string | null;

  /* 명부에서 온 것에만 붙는다. 카카오 결과에는 없다. */
  /** 안과 전문의 수. 0 이나 미상이면 안 보낸다 - 화면이 감출지 말지를
   *  다시 판단하지 않아도 되게, 없는 것은 아예 없는 채로 준다. */
  eyeDoctors?: number;
  /** 자동굴절검사기 대수. 아이 시력을 잴 수 있는 곳인지가 여기서 갈린다. */
  refractometer?: number;
  /** 개원·인허가 연도. */
  since?: number;
  /** 요일별 진료시간. 신고한 곳만 있다. */
  hours?: Record<string, [string, string]>;
  /** 지금 진료 중인지. 진료시간을 모르면 아예 안 보낸다 -
   *  false 로 보내면 "닫혔다"로 읽히는데, 실은 모르는 것이다. */
  openNow?: boolean;
  lunch?: string;
  /** 접수 마감. 진료 종료보다 이른 곳이 많아 따로 준다. */
  recv?: string;
  /** "문선빌딩 4층" 같은 층·건물 안내. */
  place?: string;

  /** 유료 노출. 광고 자리에 올라간 것에만 붙는다. 화면은 이것이 있으면
   *  '광고'라고 밝혀야 한다 - 돈 받은 자리를 검색 결과처럼 보이게 하면
   *  안 된다. */
  promotion?: { tier: string };
  /** 안경원이 취급하는 근시조절 렌즈 브랜드. 없으면 칸이 아예 안 온다. */
  brands?: string[];
};

/** One raw Kakao keyword-search document (only the fields we use). */
type KakaoDoc = {
  id: string;
  place_name: string;
  category_name: string;
  category_group_code: string;
  phone: string;
  address_name: string;
  road_address_name: string;
  x: string; // longitude
  y: string; // latitude
  place_url: string;
  distance: string; // metres from (x,y) query centre, "" when not provided
};

/**
 * Classify a Kakao medical place into the finder categories.
 *
 * 의원과 병원, 둘로만 가른다. 대학병원·종합병원을 따로 두었더니 표시가
 * 실제와 자주 어긋났다 - 중앙대학교광명병원이 종합병원으로, 안과전문병원인
 * 김안과병원도 종합병원으로 나왔다. 카카오 분류든 심평원 종별이든 그 층위는
 * 우리가 맞게 보여 줄 수 있는 자료가 아니다.
 *
 * 가르는 자는 이름이다. 의료법이 병원급에만 "병원"을 쓰게 하므로 이름 끝의
 * 병원/의원은 분류보다 믿을 만하다. 분류로는 안과인지만 본다.
 *
 * Returns null for anything that is not an eye-care facility.
 */
function classifyMedical(
  placeName: string,
  categoryName: string,
): FacilityCategory | null {
  // 카카오는 모든 의료기관 분류 앞에 "병원"을 붙인다("의료,건강 > 병원 >
  // 안과"). 그래서 병원/의원 판단에는 분류를 쓸 수 없고 이름만 본다.
  const medical =
    categoryName.includes("안과") ||
    categoryName.includes("종합병원") ||
    categoryName.includes("대학병원");
  if (!medical) return null;
  // 분류가 병원급이라고 말해 주면 그것을 믿는다. 이름만 보면 국립암센터
  // 처럼 "병원"이 안 들어간 병원급이 의원으로 나가고, 같은 기관을 명부
  // 경로로 받을 때와 값이 달라진다.
  if (categoryName.includes("종합병원") || categoryName.includes("대학병원")) {
    return "hospital";
  }
  // 이름에 아무 표시가 없으면 의원이다 - 명부 2041곳 중 1790곳이 의원이다.
  return isHospitalName(placeName) ? "hospital" : "clinic";
}

/**
 * 이름만 보고 병원급인지 가른다.
 *
 * 의료법이 병원급에만 "병원"을 쓰게 한다. 공공은 "의료원"을 쓰고(국립중앙
 * 의료원, 성남시의료원) 명부의 병원급 251곳 중 25곳이 그쪽이다. 의원
 * 1790곳 중 이름에 의료원이 들어간 곳은 없다.
 */
function isHospitalName(name: string): boolean {
  return name.includes("병원") || name.includes("의료원");
}

/**
 * Kakao's own status, kept rather than flattened into a generic failure.
 *
 * Which number it is decides who has to fix it, and they mean very different
 * things: 401 is a bad or expired REST key, 403 is the server's IP not being on
 * the app's allow-list, 429 is quota. Collapsing all three into "upstream
 * error" meant every outage looked identical from the outside and had to be
 * diagnosed by reading server logs.
 */
class KakaoError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`kakao ${status}: ${body.slice(0, 200)}`);
    this.name = "KakaoError";
  }
}

/** What a given status means for whoever has to act on it. */
function kakaoHint(status: number): string {
  switch (status) {
    case 401:
      return "REST key rejected — wrong or expired key";
    case 403:
      return "forbidden — the server IP is probably not on the Kakao app's allow-list";
    case 429:
      return "quota exceeded for today";
    default:
      return "unexpected response from Kakao";
  }
}

/** Shared 502 body so both search endpoints report a failure the same way. */
function respondKakaoFailure(res: express.Response, err: unknown, where: string): void {
  if (err instanceof KakaoError) {
    console.error(
      `[${where}] kakao ${err.status} — ${kakaoHint(err.status)} :: ${err.body.slice(0, 300)}`,
    );
    res.status(502).json({
      error: "facility search failed",
      code: "upstream_error",
      // The upstream status and hint, not the key or the request. Enough to
      // tell whether this is ours to fix or the Kakao app owner's.
      upstreamStatus: err.status,
      hint: kakaoHint(err.status),
    });
    return;
  }
  console.error(`[${where}] kakao search failed`, err);
  res.status(502).json({ error: "facility search failed", code: "upstream_error" });
}

async function kakaoKeywordSearch(
  query: string,
  lat: number,
  lng: number,
  radius: number,
  categoryGroupCode?: string,
): Promise<KakaoDoc[]> {
  const params = new URLSearchParams({
    query,
    x: String(lng),
    y: String(lat),
    radius: String(radius),
    sort: "distance",
    size: "15",
  });
  if (categoryGroupCode) params.set("category_group_code", categoryGroupCode);

  const resp = await fetch(
    `https://dapi.kakao.com/v2/local/search/keyword.json?${params.toString()}`,
    { headers: { Authorization: `KakaoAK ${KAKAO_REST_KEY}` } },
  );
  if (!resp.ok) {
    throw new KakaoError(resp.status, await resp.text().catch(() => ""));
  }
  const data = (await resp.json()) as { documents?: KakaoDoc[] };
  return data.documents ?? [];
}

/** 종류마다 가까운 순으로 이만큼 읽고, 실제 거리로 거른 뒤 합쳐서 자른다. */
const PER_KIND_LIMIT = 200;
const TOTAL_LIMIT = 80;

type EyeClinicRow = {
  ykiho: string;
  name: string;
  kind: string;
  address: string;
  phone: string | null;
  homepage: string | null;
  lat: number;
  lng: number;
  eye_doctors: number | null;
  opened_on: string | null;
  hours: unknown;
  lunch: string | null;
  recv: string | null;
  place: string | null;
};

type OpticalShopRow = {
  license_no: string;
  name: string;
  address: string;
  phone: string | null;
  lat: number;
  lng: number;
  refractometer: number;
  licensed_on: string | null;
};

/**
 * 지금 진료 중인지.
 *
 * 모르면 undefined 다. false 로 답하면 화면이 "닫힘"으로 그리는데, 심평원에
 * 진료시간을 신고한 안과가 셋 중 하나뿐이라 그 대부분이 억울하게 닫힌
 * 것으로 보인다.
 *
 * 서버 시각이 곧 한국 시각이라는 보장이 없어 KST 로 맞춰 읽는다.
 */
function openNowIn(hours: unknown): boolean | undefined {
  if (hours == null || typeof hours !== "object") return undefined;
  const table = hours as Record<string, unknown>;
  const kst = new Date(Date.now() + 9 * 3600 * 1000);
  // getUTC* 를 쓰는 이유는 위에서 이미 9시간을 더했기 때문이다.
  const day = (kst.getUTCDay() + 6) % 7; // 월=0
  const slot = table[String(day)];
  if (!Array.isArray(slot) || slot.length < 2) return false;
  const [from, to] = slot as [string, string];
  const now = kst.getUTCHours() * 100 + kst.getUTCMinutes();
  const a = Number.parseInt(from, 10);
  const b = Number.parseInt(to, 10);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return undefined;
  return now >= a && now <= b;
}

/** 진료시간과 지금 진료 중인지. 없으면 두 필드 다 안 붙인다. */
function hoursFields(hours: unknown) {
  if (hours == null) return {};
  const open = openNowIn(hours);
  return {
    hours: hours as Record<string, [string, string]>,
    ...(open !== undefined ? { openNow: open } : {}),
  };
}

/** "19960730" 이나 "2026-09-03" 에서 연도만. 형식이 자료마다 다르다. */
function yearOf(v: string | null): { since?: number } {
  if (!v) return {};
  const y = Number.parseInt(v.slice(0, 4), 10);
  return Number.isFinite(y) && y >= 1900 && y <= 2100 ? { since: y } : {};
}

/**
 * 명부에서 반경 안의 안과·안경점을 고른다.
 *
 * 위도 1도는 어디서나 약 111km 지만 경도 1도는 위도에 따라 줄어든다.
 * 사각형으로 먼저 크게 자르고(인덱스가 듣는다) 그 다음 실제 거리로
 * 거른다 - 사각형만으로 자르면 모서리 쪽이 반경 밖인데도 들어온다.
 */
/** 명부 한 줄 → 화면이 읽는 모양. 목록과 광고가 같은 함수를 쓴다 -
 *  두 군데에 같은 매핑을 두면 한쪽만 고치는 일이 생긴다. */
function clinicToDTO(c: EyeClinicRow, distanceKm: number): FacilityDTO {
  return {
    id: `hira:${c.ykiho}`,
    name: c.name,
    // 명부의 kind 는 심평원 종별("university" | "general" | "clinic")이다.
    // 화면은 의원과 병원 둘로만 나눈다 - 위 classifyMedical 참고.
    category: c.kind === "clinic" ? "clinic" : "hospital",
    address: c.address,
    roadAddress: c.address,
    lat: c.lat,
    lng: c.lng,
    phone: c.phone,
    distanceKm: Number(distanceKm.toFixed(2)),
    placeUrl: c.homepage,
    ...(c.eye_doctors != null && c.eye_doctors > 0
      ? { eyeDoctors: c.eye_doctors }
      : {}),
    ...yearOf(c.opened_on),
    ...hoursFields(c.hours),
    ...(c.lunch ? { lunch: c.lunch } : {}),
    ...(c.recv ? { recv: c.recv } : {}),
    ...(c.place ? { place: c.place } : {}),
  };
}

function shopToDTO(sh: OpticalShopRow, distanceKm: number): FacilityDTO {
  return {
    id: `opt:${sh.license_no}`,
    name: sh.name,
    category: "optical",
    address: sh.address,
    roadAddress: sh.address,
    lat: sh.lat,
    lng: sh.lng,
    phone: sh.phone,
    distanceKm: Number(distanceKm.toFixed(2)),
    placeUrl: null,
    ...(sh.refractometer > 0 ? { refractometer: sh.refractometer } : {}),
    ...yearOf(sh.licensed_on),
  };
}

async function directoryFacilities(
  lat: number,
  lng: number,
  radiusM: number,
  kind: "eye" | "optical" | "both",
): Promise<FacilityDTO[]> {
  const km = radiusM / 1000;
  const dLat = km / 111;
  const dLng = km / (111 * Math.max(Math.cos((lat * Math.PI) / 180), 0.1));
  const box = {
    lat: { gte: lat - dLat, lte: lat + dLat },
    lng: { gte: lng - dLng, lte: lng + dLng },
  };

  // 가까운 것부터 자른다. 그냥 take 로 자르면 상자 안에서 아무 300개가
  // 뽑혀, 서울처럼 밀집한 곳에서는 바로 옆 안과가 목록에 없을 수 있다.
  // 정렬은 평면 근사로 충분하다 - 순서만 정하면 되고, 실제 거리는 아래에서
  // 하버사인으로 다시 잰다.
  const cosLat = Math.max(Math.cos((lat * Math.PI) / 180), 0.1);
  const order = { lat, lng, cosLat, limit: PER_KIND_LIMIT };
  const wantEye = kind !== "optical";
  const wantOptical = kind !== "eye";
  const [clinics, shops] = await Promise.all([
    !wantEye ? [] : prisma.$queryRaw<EyeClinicRow[]>`
      SELECT * FROM "eye_clinic"
      WHERE lat BETWEEN ${box.lat.gte} AND ${box.lat.lte}
        AND lng BETWEEN ${box.lng.gte} AND ${box.lng.lte}
      ORDER BY (lat - ${order.lat}) ^ 2
             + ((lng - ${order.lng}) * ${order.cosLat}) ^ 2
      LIMIT ${order.limit}`,
    !wantOptical ? [] : prisma.$queryRaw<OpticalShopRow[]>`
      SELECT * FROM "optical_shop"
      WHERE lat BETWEEN ${box.lat.gte} AND ${box.lat.lte}
        AND lng BETWEEN ${box.lng.gte} AND ${box.lng.lte}
      ORDER BY (lat - ${order.lat}) ^ 2
             + ((lng - ${order.lng}) * ${order.cosLat}) ^ 2
      LIMIT ${order.limit}`,
  ]);

  const out: FacilityDTO[] = [];
  for (const c of clinics) {
    const d = haversineKm(lat, lng, c.lat, c.lng);
    if (d > km) continue;
    out.push(clinicToDTO(c, d));
  }
  for (const sh of shops) {
    const d = haversineKm(lat, lng, sh.lat, sh.lng);
    if (d > km) continue;
    out.push(shopToDTO(sh, d));
  }
  out.sort((a, b) => (a.distanceKm ?? 0) - (b.distanceKm ?? 0));
  // 화면은 목록을 스크롤해 훑는 자리다. 반경 안이 수백 곳이어도 그만큼
  // 내려보내면 목록만 무거워진다.
  return out.slice(0, TOTAL_LIMIT);
}

/* ---- 유료 노출 ---------------------------------------------------- *
 *                                                                     *
 * 광고는 목록 위에 따로 둔다. 거리순 안에 섞어 올리면 "내 주변 찾기"      *
 * 라는 말이 무너진다 - 9km 떨어진 광고가 100m 안 가게보다 위에 온다.     *
 * ------------------------------------------------------------------- */


/** 검색 결과의 id 에서 광고 대조용 열쇠를 꺼낸다.
 *  id 는 `hira:요양기호` 또는 `opt:인허가번호` 로 만들어진다. */
function promotionKeyOf(f: FacilityDTO): { kind: string; key: string } | null {
  const [prefix, ...rest] = f.id.split(":");
  const key = rest.join(":");
  if (key === "") return null;
  if (prefix === "hira") return { kind: "eye", key };
  if (prefix === "opt") return { kind: "optical", key };
  // 카카오로 떨어진 결과는 열쇠가 없다. 광고도 붙일 수 없다.
  return null;
}

/**
 * 광고를 뽑아 목록 위로 올린다.
 *
 * 살아 있는 광고에서 출발한다. 검색 결과에서 고르면 안 된다 - 목록은
 * 가까운 80곳으로 잘려 나가는데, 강남처럼 안경점이 빽빽한 곳에서는 3km
 * 떨어진 광고주가 80등 밖으로 밀려 아예 후보에 들지 못한다. 돈을 낸
 * 업체가 빽빽한 동네일수록 안 보이는 셈이었다.
 *
 * 살아 있는 광고는 많아야 수십 건이라 통째로 읽어도 된다.
 *
 * 뽑은 것은 목록에서 뺀다. 위아래에 같은 가게가 두 번 나오면 광고인지
 * 검색 결과인지 헷갈리고, 목록이 한 칸 낭비된다.
 */
async function promotedFacilities(
  lat: number,
  lng: number,
  radiusM: number,
  kind: "eye" | "optical" | "both",
): Promise<FacilityDTO[]> {
  // 광고 반경은 따로 좁게 잡지만, 사용자가 더 좁게 찾고 있으면 그쪽을
  // 따른다. 1km 만 보겠다는 사람에게 4km 밖 광고를 올리면 그건 검색
  // 결과가 아니라 끼워 넣은 것이다.
  const adKm = Math.min(AD_RADIUS_KM, radiusM / 1000);
  const now = new Date();
  let rows: { kind: string; key: string; tier: string }[] = [];
  try {
    rows = await prisma.facility_promotion.findMany({
      where: {
        ...(kind === "both" ? {} : { kind }),
        starts_at: { lte: now },
        ends_at: { gte: now },
      },
      select: { kind: true, key: true, tier: true },
    });
  } catch {
    // 광고를 못 읽는다고 검색이 멈출 이유는 없다.
    return [];
  }
  if (rows.length === 0) return [];

  const eyeKeys = rows.filter((r) => r.kind === "eye").map((r) => r.key);
  const opticalKeys = rows.filter((r) => r.kind === "optical").map((r) => r.key);
  const [clinics, shops] = await Promise.all([
    eyeKeys.length > 0
      ? prisma.eye_clinic.findMany({ where: { ykiho: { in: eyeKeys } } })
      : Promise.resolve([]),
    opticalKeys.length > 0
      ? prisma.optical_shop.findMany({ where: { license_no: { in: opticalKeys } } })
      : Promise.resolve([]),
  ]);

  const tierOf = new Map(rows.map((r) => [`${r.kind}:${r.key}`, r.tier]));
  const out: FacilityDTO[] = [];
  for (const c of clinics) {
    const d = haversineKm(lat, lng, c.lat, c.lng);
    if (d > adKm) continue;
    out.push({
      ...clinicToDTO(c, d),
      promotion: { tier: tierOf.get(`eye:${c.ykiho}`) ?? "premium" },
    });
  }
  for (const sh of shops) {
    const d = haversineKm(lat, lng, sh.lat, sh.lng);
    if (d > adKm) continue;
    out.push({
      ...shopToDTO(sh, d),
      promotion: { tier: tierOf.get(`optical:${sh.license_no}`) ?? "premium" },
    });
  }
  // 가까운 쪽이 자리를 가져간다. 자리는 하나고(AD_SLOTS), 둘레 5km 에는
  // 여러 동이 들어와 후보가 여럿일 수 있다. 사용자가 서 있는 동을 매번
  // 되묻는 것보다 싸고, 보통 그쪽이 그 동의 광고주다.
  out.sort((a, b) => (a.distanceKm ?? 0) - (b.distanceKm ?? 0));
  return out.slice(0, AD_SLOTS);
}

/**
 * 광고 중인 곳에 표를 단다.
 *
 * 상위 광고 자리(promotedFacilities)와 다른 일이다. 저쪽은 "누구를 맨 위로
 * 올릴까"를 정하고 자리가 세 개뿐이라, 돈을 낸 네 번째 업체는 목록 어딘가에
 * 아무 표 없이 섞인다. 검색으로 들어온 사람에게는 아예 광고 자리가 없어
 * 표시가 하나도 남지 않았다.
 *
 * 순서는 건드리지 않는다. 다는 것은 표뿐이다.
 */
async function markPromoted(list: FacilityDTO[]): Promise<FacilityDTO[]> {
  if (list.length === 0) return list;
  const now = new Date();
  let rows: { kind: string; key: string; tier: string }[] = [];
  try {
    rows = await prisma.facility_promotion.findMany({
      where: { starts_at: { lte: now }, ends_at: { gte: now } },
      select: { kind: true, key: true, tier: true },
    });
  } catch {
    // 광고를 못 읽는다고 목록이 비면 안 된다. 표만 빠진다.
    return list;
  }
  if (rows.length === 0) return list;
  // DTO 의 id 는 "hira:<ykiho>" | "opt:<license_no>" 다.
  const tierOf = new Map(
    rows.map((r) => [`${r.kind === "eye" ? "hira" : "opt"}:${r.key}`, r.tier]),
  );
  return list.map((f) => {
    const tier = tierOf.get(f.id);
    return tier == null ? f : { ...f, promotion: { tier } };
  });
}

/**
 * 안경원이 취급하는 브랜드를 붙인다.
 *
 * 명부(optical_shop)에는 없는 값이다 - 공공데이터라 우리가 쓰면 다음
 * 갱신에 지워진다. 파트너 계정이 들고 있고, 인허가번호로 잇는다.
 *
 * 광고(markPromoted)와 다른 축이다. 돈을 냈는지와 무엇을 파는지는 별개라,
 * 순서에는 관여하지 않고 표시만 붙인다.
 */
async function markBrands(list: FacilityDTO[]): Promise<FacilityDTO[]> {
  const keys = list
    .filter((f) => f.category === "optical")
    .map((f) => f.id.replace(/^opt:/, ""));
  if (keys.length === 0) return list;
  let rows: { facility_key: string | null; brands: string[] }[] = [];
  try {
    rows = await prisma.hospital_account.findMany({
      where: { facility_kind: "optical", facility_key: { in: keys } },
      select: { facility_key: true, brands: true },
    });
  } catch {
    // 브랜드를 못 읽는다고 목록이 비면 안 된다. 표시만 빠진다.
    return list;
  }
  const byKey = new Map(
    rows.filter((r) => r.brands.length > 0).map((r) => [r.facility_key!, r.brands]),
  );
  if (byKey.size === 0) return list;
  return list.map((f) => {
    const b = byKey.get(f.id.replace(/^opt:/, ""));
    return b == null ? f : { ...f, brands: b };
  });
}

/** 광고로 올라간 것을 목록에서 뺀다. */
function withoutAds(list: FacilityDTO[], ads: FacilityDTO[]): FacilityDTO[] {
  if (ads.length === 0) return list;
  const taken = new Set(ads.map((a) => a.id));
  return list.filter((f) => !taken.has(f.id));
}

/** 한 곳만. 통합 검색에서 고른 시설을 찾기 화면이 바로 펼치는 데 쓴다 -
 *  고른 곳이 내 주변 목록에 없을 수 있어(먼 동네) 목록에서 찾을 수 없다.
 *  id 는 `hira:요양기호` 또는 `opt:인허가번호` 다. */
/** 시설 id(`hira:…` / `opt:…`) 를 광고 표가 쓰는 (kind, key) 로 옮긴다.
 *  찾기 화면은 자료 출처로 이름을 붙였고 광고 표는 업종으로 붙였다. */
function facilityIdToPromotionKey(
  id: string,
): { kind: "eye" | "optical"; key: string } | null {
  const [prefix, ...rest] = id.split(":");
  const key = rest.join(":");
  if (key === "") return null;
  if (prefix === "hira") return { kind: "eye", key };
  if (prefix === "opt") return { kind: "optical", key };
  return null;
}

/** 오늘(KST)의 날짜. 광고주가 보는 달력은 한국 달력이다.
 *  서버 시각이 곧 한국 시각이라는 보장이 없어 9시간을 더해 읽는다. */
function todayInKST(): Date {
  const kst = new Date(Date.now() + 9 * 3600 * 1000);
  return new Date(
    Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate()),
  );
}

/**
 * 유료 노출이 보이거나 눌린 것을 센다.
 *
 * 낱개로 쌓지 않고 하루 한 줄에 더한다. 목록을 한 번 그릴 때마다 최대
 * 3줄이 생기고 스크롤하면 또 생기니, 낱개로 두면 한 달에 수백만 줄이
 * 되는데 정작 보여줄 것은 "그날 몇 번"이다.
 *
 * 광고가 걸린 시설만 센다. 아무 시설이나 세면 표가 안 팔린 곳으로 가득
 * 차고, 밖에서 아무 id 나 밀어 넣어 남의 숫자를 부풀릴 수도 있다.
 *
 * 로그인 없이 부른다 - 비로그인 사용자도 광고를 본다. 그래서 이 창구는
 * 위조할 수 있다. 지금은 살아 있는 광고로만 범위를 좁히고 한 번에 받는
 * 개수를 막아 두는 선까지다. 돈을 받기 시작하면 더 단단히 해야 한다.
 */
/**
 * POST /api/mobile/banner-events — 배너가 보였거나 눌렸다.
 *
 * facilities/promotion-events 와 같은 모양이다. 저쪽은 찾기탭 유료 노출,
 * 이쪽은 홈·커뮤니티 배너라 세는 대상만 다르다.
 *
 * 로그인 없이 부른다 - 비로그인 사용자도 광고를 본다. 그래서 위조할 수
 * 있다. 지금은 살아 있는 배너로만 범위를 좁히고 한 번에 받는 개수를
 * 막아 두는 선까지다. 돈을 받기 시작하면 더 단단히 해야 한다.
 */
router.post("/banner-events", async (req, res) => {
  const raw = Array.isArray(req.body?.events) ? req.body.events : [];
  const events = raw.slice(0, 60);

  // 같은 배너가 여러 번 들어오면 미리 합친다. UPSERT 를 이벤트 수만큼
  // 치지 않고 배너 수만큼만 친다.
  const tally = new Map<string, { impressions: number; clicks: number }>();
  for (const e of events) {
    const id = String(e?.id ?? "");
    if (!/^[0-9a-f-]{36}$/i.test(id)) continue;
    const type = String(e?.type ?? "");
    if (type !== "impression" && type !== "click") continue;
    const row = tally.get(id) ?? { impressions: 0, clicks: 0 };
    if (type === "impression") row.impressions += 1;
    else row.clicks += 1;
    tally.set(id, row);
  }
  if (tally.size === 0) {
    res.status(204).end();
    return;
  }

  // 살아 있는 배너만. 꺼졌거나 기간이 지난 것은 세지 않는다.
  const now = new Date();
  const live = await prisma.ad_banner.findMany({
    where: {
      id: { in: [...tally.keys()] },
      active: true,
      OR: [{ start_at: null }, { start_at: { lte: now } }],
      AND: [{ OR: [{ end_at: null }, { end_at: { gte: now } }] }],
    },
    select: { id: true },
  });
  const allowed = new Set(live.map((b) => b.id));

  const day = todayInKST();
  await Promise.all(
    [...tally.entries()]
      .filter(([id]) => allowed.has(id))
      .map(([id, r]) =>
        prisma.banner_stat_daily.upsert({
          where: { banner_id_day: { banner_id: id, day } },
          create: {
            banner_id: id,
            day,
            impressions: r.impressions,
            clicks: r.clicks,
          },
          update: {
            impressions: { increment: r.impressions },
            clicks: { increment: r.clicks },
            updated_at: new Date(),
          },
        }),
      ),
  );
  res.status(204).end();
});

router.post("/facilities/promotion-events", async (req, res) => {
  const raw = Array.isArray(req.body?.events) ? req.body.events : [];
  // 한 번에 받는 개수를 막는다. 화면 하나가 낼 수 있는 양을 훨씬 넘는다.
  const events = raw.slice(0, 60);

  // 같은 시설이 여러 번 들어오면 미리 합친다. UPSERT 를 이벤트 수만큼
  // 치지 않고 시설 수만큼만 친다.
  const tally = new Map<string, { kind: "eye" | "optical"; key: string; impressions: number; clicks: number }>();
  for (const e of events) {
    const parsed = facilityIdToPromotionKey(String(e?.id ?? ""));
    if (parsed == null) continue;
    const type = String(e?.type ?? "");
    if (type !== "impression" && type !== "click") continue;
    const mapKey = parsed.kind + ":" + parsed.key;
    const row =
      tally.get(mapKey) ?? { ...parsed, impressions: 0, clicks: 0 };
    if (type === "impression") row.impressions += 1;
    else row.clicks += 1;
    tally.set(mapKey, row);
  }
  if (tally.size === 0) {
    res.status(204).end();
    return;
  }

  // 광고가 살아 있는 것만 남긴다.
  const now = new Date();
  const live = await prisma.facility_promotion.findMany({
    where: {
      OR: [...tally.values()].map((r) => ({ kind: r.kind, key: r.key })),
      starts_at: { lte: now },
      ends_at: { gte: now },
    },
    select: { kind: true, key: true },
  });
  const allowed = new Set(live.map((p) => p.kind + ":" + p.key));

  const day = todayInKST();
  await Promise.all(
    [...tally.entries()]
      .filter(([mapKey]) => allowed.has(mapKey))
      .map(([, r]) =>
        prisma.promotion_stat_daily.upsert({
          where: {
            kind_key_day: { kind: r.kind, key: r.key, day },
          },
          create: {
            kind: r.kind,
            key: r.key,
            day,
            impressions: r.impressions,
            clicks: r.clicks,
          },
          update: {
            impressions: { increment: r.impressions },
            clicks: { increment: r.clicks },
            updated_at: new Date(),
          },
        }),
      ),
  );

  // 화면이 기다릴 것이 없다. 실패해도 사용자가 할 일은 없다.
  res.status(204).end();
});

router.get("/facilities/by-id", async (req, res) => {
  const id = String(req.query.id ?? "");
  const lat = parseOptionalFloat(req.query.lat);
  const lng = parseOptionalFloat(req.query.lng);
  const [prefix, ...rest] = id.split(":");
  const key = rest.join(":");
  if (key === "") {
    res.status(400).json({ error: "bad id", code: "bad_request" });
    return;
  }
  const here = lat != null && lng != null;

  if (prefix === "hira") {
    const c = await prisma.eye_clinic.findUnique({ where: { ykiho: key } });
    if (c == null) {
      res.status(404).json({ error: "not found", code: "not_found" });
      return;
    }
    const f = clinicToDTO(c, here ? haversineKm(lat, lng, c.lat, c.lng) : 0);
    // 검색으로 바로 들어와도 광고 중인지 드러나야 한다.
    const [marked] = await markBrands(await markPromoted([f]));
    if (!here) f.distanceKm = null;
    res.json(marked);
    return;
  }
  if (prefix === "opt") {
    const sh = await prisma.optical_shop.findUnique({ where: { license_no: key } });
    if (sh == null) {
      res.status(404).json({ error: "not found", code: "not_found" });
      return;
    }
    const f = shopToDTO(sh, here ? haversineKm(lat, lng, sh.lat, sh.lng) : 0);
    const [marked] = await markBrands(await markPromoted([f]));
    if (!here) f.distanceKm = null;
    res.json(marked);
    return;
  }
  res.status(404).json({ error: "not found", code: "not_found" });
});

/**
 * 이름으로 안과·안경점을 찾는다.
 *
 * 경로를 /facilities/search 로 두었다가 치료탭이 쓰던 같은 이름의 라우트를
 * 덮어버렸다. Express 는 먼저 등록된 쪽이 이기므로, 나중 것이 죽은 줄도
 * 모르고 남는다. 하는 일이 다르니 이름도 달라야 한다.
 *
 * 주변 찾기와 다른 길이다. 사람들은 "우리 동네 어디 있지"만 궁금한 게
 * 아니라 "그 병원 정보 좀"으로도 온다. 그때 좌표는 순서를 정하는 데만
 * 쓰고, 없으면 이름순으로 낸다.
 *
 * 주소도 함께 본다. "압구정 안경"처럼 지역을 섞어 치는 사람이 많다.
 */
router.get("/facilities/by-name", async (req, res) => {
  const q = String(req.query.q ?? "").trim();
  if (q.length < 2) {
    res.json({ places: [] as FacilityDTO[] });
    return;
  }
  const kindParam = String(req.query.kind ?? "");
  const kind =
    kindParam === "eye" || kindParam === "optical" ? kindParam : "both";
  const lat = parseOptionalFloat(req.query.lat);
  const lng = parseOptionalFloat(req.query.lng);

  const like = { contains: q, mode: "insensitive" as const };
  const [clinics, shops] = await Promise.all([
    kind === "optical"
      ? Promise.resolve([])
      : prisma.eye_clinic.findMany({
          where: { closed_at: null, OR: [{ name: like }, { address: like }] },
          take: 40,
        }),
    kind === "eye"
      ? Promise.resolve([])
      : prisma.optical_shop.findMany({
          where: { closed_at: null, OR: [{ name: like }, { address: like }] },
          take: 40,
        }),
  ]);

  const hasHere = lat != null && lng != null;
  const out: FacilityDTO[] = [
    ...clinics.map((c) =>
      clinicToDTO(c, hasHere ? haversineKm(lat, lng, c.lat, c.lng) : 0),
    ),
    ...shops.map((sh) =>
      shopToDTO(sh, hasHere ? haversineKm(lat, lng, sh.lat, sh.lng) : 0),
    ),
  ];
  // 좌표를 모르면 거리를 지운다. 0km 로 보이면 바로 앞에 있다는 뜻이 된다.
  if (!hasHere) for (const f of out) f.distanceKm = null;

  out.sort((a, b) =>
    hasHere
      ? (a.distanceKm ?? 0) - (b.distanceKm ?? 0)
      : a.name.localeCompare(b.name),
  );
  res.json({ places: await markBrands(await markPromoted(out.slice(0, 40))) });
});

router.get("/facilities", async (req, res) => {
  const lat = parseOptionalFloat(req.query.lat);
  const lng = parseOptionalFloat(req.query.lng);
  if (lat == null || lng == null) {
    res.status(400).json({ error: "lat and lng are required", code: "bad_request" });
    return;
  }
  // Kakao caps radius at 20 km. Hospitals are sparse, so default wide.
  const radius = Math.min(
    Math.max(parseOptionalFloat(req.query.radius) ?? 10000, 500),
    20000,
  );

  // 명부가 먼저다. 심평원 진료과목으로 확정된 목록이라, 상호명으로 안과를
  // 추측하던 카카오 결과보다 정확하다. 명부가 아직 비어 있는 배포에서는
  // 카카오로 떨어진다.
  // 종류를 서버가 알아야 한다. 섞어서 가까운 순으로 자르면 안경점이
  // 훨씬 촘촘해 자리를 다 먹는다 - 서울시청 반경 2km 에서 80곳 중 안경점이
  // 77곳이었고, 안과 찾기 화면에는 안과가 3곳만 남았다.
  const kindParam = String(req.query.kind ?? "");
  const kind =
    kindParam === "eye" || kindParam === "optical" ? kindParam : "both";
  const fromDirectory = await directoryFacilities(lat, lng, radius, kind);
  if (fromDirectory.length > 0) {
    // 키 이름은 카카오 경로와 같아야 한다. 앱은 places 를 읽는데 명부만
    // facilities 로 보내고 있어, 200 을 받고도 목록이 늘 비었다.
    const ads = await promotedFacilities(lat, lng, radius, kind);
    res.json({
      places: await markBrands(await markPromoted(withoutAds(fromDirectory, ads))),
      ads: await markBrands(ads),
      source: "directory",
    });
    return;
  }

  if (!KAKAO_REST_KEY) {
    res
      .status(503)
      .json({ error: "facility search unavailable", code: "no_kakao_key" });
    return;
  }

  const byId = new Map<string, FacilityDTO>();
  const add = (doc: KakaoDoc, category: FacilityCategory) => {
    const dLat = Number.parseFloat(doc.y);
    const dLng = Number.parseFloat(doc.x);
    if (!Number.isFinite(dLat) || !Number.isFinite(dLng)) return;
    const existing = byId.get(doc.id);
    // 같은 곳이 여러 검색에 걸리면 먼저 들어온 것을 남긴다. 분류가 이름
    // 하나로 정해져 어느 쪽이 먼저든 같다.
    if (existing) return;
    const distM = Number.parseFloat(doc.distance);
    byId.set(doc.id, {
      id: doc.id,
      name: doc.place_name,
      category,
      address: doc.address_name || null,
      roadAddress: doc.road_address_name || null,
      lat: dLat,
      lng: dLng,
      phone: doc.phone || null,
      distanceKm: Number.isFinite(distM)
        ? Math.round((distM / 1000) * 100) / 100
        : haversineKm(lat, lng, dLat, dLng),
      placeUrl: doc.place_url || null,
    });
  };

  try {
    // Run the medical searches (HP8 = 병원) and the optical search together.
    // Medical results are classified by category_name; 안경점 is optical.
    //
    // kind 를 여기서도 지킨다. 명부가 있을 때는 directoryFacilities 가
    // 걸러 주는데 이 폴백은 늘 네 검색을 다 돌려, 안과만 달라고 한
    // 호출에도 안경점이 섞여 들어왔다 - 안경점이 훨씬 촘촘해 목록을
    // 통째로 먹는다(위 5327행 주석이 막으려던 바로 그 상황이다).
    const none = Promise.resolve([] as KakaoDoc[]);
    const [univ, general, eye, optical] = await Promise.all([
      kind === "optical" ? none : kakaoKeywordSearch("대학병원 안과", lat, lng, radius, "HP8"),
      kind === "optical" ? none : kakaoKeywordSearch("종합병원 안과", lat, lng, radius, "HP8"),
      kind === "optical" ? none : kakaoKeywordSearch("안과", lat, lng, radius, "HP8"),
      kind === "eye" ? none : kakaoKeywordSearch("안경점", lat, lng, radius),
    ]);

    // 같은 곳이 여러 검색에 걸려도 분류는 이름 하나로 정해지므로, 어느
    // 검색에서 먼저 들어오든 결과가 같다(add 는 먼저 들어온 것을 남긴다).
    for (const d of [...univ, ...general, ...eye]) {
      const cls = classifyMedical(d.place_name, d.category_name);
      if (cls) add(d, cls);
    }
    for (const d of optical) {
      // Kakao tags these as "... > 안경,콘택트렌즈 > 안경점". Guard against
      // unrelated keyword hits by requiring 안경 in the category.
      if (d.category_name.includes("안경")) add(d, "optical");
    }

    const places = Array.from(byId.values()).sort(
      (a, b) => (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity),
    );
    res.json({ places });
  } catch (err) {
    respondKakaoFailure(res, err, "facilities");
  }
});

/** Kakao keyword search without an origin point — used when the caller gave
 * a region NAME (e.g. "서울 강남구") rather than resolved coordinates, so
 * there's nothing to search "near". Results are relevance-ranked, not
 * distance-ranked. */
async function kakaoKeywordSearchByText(query: string): Promise<KakaoDoc[]> {
  const params = new URLSearchParams({ query, size: "15" });
  const resp = await fetch(
    `https://dapi.kakao.com/v2/local/search/keyword.json?${params.toString()}`,
    { headers: { Authorization: `KakaoAK ${KAKAO_REST_KEY}` } },
  );
  if (!resp.ok) throw new KakaoError(resp.status, await resp.text().catch(() => ""));
  const data = (await resp.json()) as { documents?: KakaoDoc[] };
  return data.documents ?? [];
}

/* ------------------------------------------------------------------ *
 * GET /api/mobile/treatment/hospitals?categoryKey=&sido=&sigungu=     *
 *                                                                    *
 * 치료탭 목록. 카카오를 거치지 않고 우리가 온보딩한 프로필만 돌려준다.  *
 *                                                                    *
 * 카카오로 전국 안과를 뿌리면 목록의 대부분이 이름과 주소뿐인 껍데기가  *
 * 된다 — 진료시간도 후기도 치료 가격도 우리가 등록한 병원에만 있다.     *
 * 치료탭은 "이 치료를 받을 병원을 고른다"는 자리라 알맹이 없는 행이     *
 * 섞이면 고를 수가 없다. 전국 목록이 필요하면 병원찾기 탭으로.          *
 *                                                                    *
 * 지역은 입구가 아니라 필터다. 온보딩 병원이 전국에 흩어져 있어         *
 * 지역부터 고르게 하면 대부분의 지역에서 빈 화면이 나온다.              *
 * ------------------------------------------------------------------ */

/** 시/도 표기가 갈린다("경기도" vs 카카오의 "경기", "강원특별자치도").
 *  앞 두 글자면 17개 시/도가 서로 겹치지 않게 구분된다. */
function sidoMatches(address: string, sido: string): boolean {
  return address.startsWith(sido.slice(0, 2));
}

/** 프로필에는 병원 종류 컬럼이 없다(카카오가 주던 분류였다). 이름으로
 *  가늠하고 아니면 의원 — 온보딩 대상은 대부분 안과의원이다. */
function categoryFromName(name: string): FacilityCategory {
  return isHospitalName(name) ? "hospital" : "clinic";
}

/** 이 병원이 해당 치료를 하는가.
 *
 *  treatment_categories 가 정답이다. 다만 백엔드가 먼저 배포되고 병원이 아직
 *  저장을 다시 하지 않은 동안에는 비어 있을 수 있어, 그때는 예전처럼
 *  이벤트 항목의 category 로 넘어간다. 두 곳이 다 비면 그 치료는 안 하는 것이다. */
function offersCategory(
  p: { treatment_categories?: string[]; treatment_items?: unknown },
  categoryKey: string,
): boolean {
  const cats = p.treatment_categories ?? [];
  if (cats.length > 0) return cats.includes(categoryKey);
  // 아직 한 번도 저장하지 않은 프로필만 예전 방식으로 읽는다. 무조건 함께
  // 보면, 카테고리를 제대로 고른 병원도 이벤트에 붙은 카테고리로 검색에
  // 걸려 "안 하는 치료"로 노출된다.
  const items = (p.treatment_items ?? []) as { category?: string }[];
  return Array.isArray(items) && items.some((it) => it?.category === categoryKey);
}

router.get("/treatment/hospitals", async (req, res) => {
  const categoryKey = String(req.query.categoryKey ?? "").trim();
  const sido = String(req.query.sido ?? "").trim();
  const sigungu = String(req.query.sigungu ?? "").trim();

  const profiles = await prisma.hospital_profile.findMany({
    where: { status: "published" },
  });

  const reviewStats = await prisma.hospital_review.groupBy({
    by: ["kakao_place_id"],
    where: {
      kakao_place_id: { in: profiles.map((p) => p.kakao_place_id) },
      status: "visible",
    },
    _count: { _all: true },
    _avg: { rating: true },
  });
  const statByPlaceId = new Map(
    reviewStats.map((r) => [
      r.kakao_place_id,
      { count: r._count._all, avg: r._avg.rating },
    ]),
  );

  // 온보딩 규모가 수십 곳이라 메모리에서 거른다. JSON 컬럼(treatment_items)을
  // SQL로 뒤지는 것보다 읽기 쉽고, 이 크기에서는 차이도 없다.
  const rows = profiles.filter((p) => {
    const address = p.address ?? "";
    if (sido !== "" && !sidoMatches(address, sido)) return false;
    if (sigungu !== "" && sigungu !== "전체" && !address.includes(sigungu)) return false;
    if (categoryKey !== "" && !offersCategory(p, categoryKey)) return false;
    return true;
  });

  const decorated = rows.map((p) => {
    const stat = statByPlaceId.get(p.kakao_place_id);
    return {
      id: p.kakao_place_id,
      name: p.name,
      category: categoryFromName(p.name),
      address: toDistrictAddress(p.address),
      roadAddress: p.address,
      lat: p.latitude,
      lng: p.longitude,
      phone: p.phone,
      distanceKm: null,
      // 카카오 장소 상세는 place id로 바로 열린다 — 상세 화면의 "카카오맵에서
      // 보기"가 쓰는 링크라 검색 응답 없이도 만들 수 있다.
      placeUrl: `https://place.map.kakao.com/${p.kakao_place_id}`,
      partner: true,
      verified: p.verified,
      eyelogLinked: p.hospital_id != null,
      // 목록 전체가 우리가 등록한 병원이라, 뱃지는 "이 치료를 한다"가 아니라
      // 여기까지 온 이유를 확인해 주는 표시로 남는다.
      treatmentCategories: p.treatment_categories ?? [],
      offersChosen: categoryKey !== "",
      description: p.tagline ?? p.description ?? null,
      keywords: p.keywords,
      thumbnailUrl: p.thumbnail_url ?? p.images[0] ?? null,
      treatmentItems: (p.treatment_items ?? []) as unknown[],
      reviewCount: stat?.count ?? 0,
      ratingAvg: stat?.avg ?? null,
    };
  });

  // eyelog 연동 병원이 먼저.
  //
  // 노출 자격과 후기 자격은 다른 질문에 답한다. 노출은 "이 병원 정보가 쓸모
  // 있나"(= 프로필이 채워졌나)이고, 후기는 "이 사람이 진짜 환자인가"(= 진료
  // 기록이 있나)다. 노출까지 연동에 묶으면 myodoc에만 가입한 병원은 정보를
  // 아무리 채워도 보이지 않아 성장이 막힌다. 대신 연동한 병원을 위로 올리고
  // 뱃지를 달아, 연동이 장벽이 아니라 이득이 되게 한다.
  //
  // 근거 없는 우대가 아니다 - 연동 병원은 측정이 자동으로 흘러 들어오고
  // 그곳 환자만 후기를 쓸 수 있어, 실제로 더 확인된 선택지다.
  decorated.sort(
    (a, b) =>
      Number(b.eyelogLinked) - Number(a.eyelogLinked) ||
      (b.ratingAvg ?? 0) - (a.ratingAvg ?? 0) ||
      b.reviewCount - a.reviewCount ||
      a.name.localeCompare(b.name, "ko"),
  );

  res.json({ places: decorated });
});

/* ------------------------------------------------------------------ *
 * Treatment finder (치료 항목별 병원 찾기)                              *
 *                                                                    *
 * GET /api/mobile/facilities/search?keyword=&region=                  *
 *                                                                    *
 * Public. Companion to /facilities above, for the "pick a treatment,  *
 * then a region" flow instead of GPS-radius search — there's no       *
 * origin point, so this queries Kakao by region NAME + treatment      *
 * keyword text instead of x/y/radius. `region` and `keyword` are both *
 * free text (e.g. region="서울 강남구", keyword="드림렌즈") since       *
 * neither the app nor this backend has a persisted region/treatment   *
 * taxonomy — the client sends whatever label it showed the user.      *
 * ------------------------------------------------------------------ */
router.get("/facilities/search", async (req, res) => {
  if (!KAKAO_REST_KEY) {
    res
      .status(503)
      .json({ error: "facility search unavailable", code: "no_kakao_key" });
    return;
  }

  const region =
    typeof req.query.region === "string" ? req.query.region.trim() : "";
  // The treatment the user picked, e.g. "dreamLens". It decides who gets a
  // badge and who rises, NOT what we ask Kakao.
  const categoryKey =
    typeof req.query.categoryKey === "string" ? req.query.categoryKey.trim() : "";

  if (!region) {
    res.status(400).json({ error: "region is required", code: "bad_request" });
    return;
  }

  // Deliberately region + "안과" only.
  //
  // Kakao Local matches place names and categories — it has no idea which
  // clinic performs 드림렌즈. Putting the treatment in the query returned zero
  // results for every real treatment ("서울 강남구 드림렌즈 안과" → 0), which
  // emptied the screen precisely when the user had told us what they wanted.
  // Which clinics offer what is our data, not Kakao's, so the treatment is
  // applied below instead.
  const query = [region, "안과"].join(" ");

  try {
    const docs = await kakaoKeywordSearchByText(query);
    const places: FacilityDTO[] = [];
    for (const d of docs) {
      const cls = classifyMedical(d.place_name, d.category_name);
      if (!cls) continue; // not an eye-care result — drop it
      const lat = Number.parseFloat(d.y);
      const lng = Number.parseFloat(d.x);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
      places.push({
        id: d.id,
        name: d.place_name,
        category: cls,
        // 지번 주소를 동까지만. 목록은 '어디쯤인지'를 보여주는 자리라
        // 번지까지 들어가면 한 줄을 넘겨 정작 필요한 부분이 잘린다.
        address: toDistrictAddress(d.address_name),
        roadAddress: d.road_address_name || null,
        lat,
        lng,
        phone: d.phone || null,
        distanceKm: null, // no origin point to measure distance from
        placeUrl: d.place_url || null,
      });
    }

    // Join Kakao's places to our own profiles on the kakao place id, then order
    // them: clinics on the platform that offer the chosen treatment, then other
    // clinics on the platform, then everyone else in Kakao's own order.
    //
    // Kakao's ranking is kept as the base because its API exposes no rating or
    // review count to sort by — only names, addresses and coordinates.
    const profiles = await prisma.hospital_profile.findMany({
      where: { kakao_place_id: { in: places.map((p) => p.id) } },
    });
    const byPlaceId = new Map(profiles.map((p) => [p.kakao_place_id, p]));

    const reviewStats = await prisma.hospital_review.groupBy({
      by: ["kakao_place_id"],
      where: { kakao_place_id: { in: [...byPlaceId.keys()] }, status: "visible" },
      _count: { _all: true },
      _avg: { rating: true },
    });
    const statByPlaceId = new Map(
      reviewStats.map((r) => [
        r.kakao_place_id,
        { count: r._count._all, avg: r._avg.rating },
      ]),
    );

    const decorated = places.map((place, kakaoRank) => {
      const profile = byPlaceId.get(place.id);
      const offersChosen =
        categoryKey !== "" && profile != null && offersCategory(profile, categoryKey);
      const stat = statByPlaceId.get(place.id);
      return {
        ...place,
        kakaoRank,
        partner: profile != null,
        verified: profile?.verified ?? false,
        // Linked to a hospital on the clinician platform. Shown as the
        // "eyelog 연동" badge — it means measurements flow in automatically,
        // which is a stronger trust signal to a parent than anything the
        // clinic writes about itself.
        eyelogLinked: profile?.hospital_id != null,
        treatmentCategories: profile?.treatment_categories ?? [],
        offersChosen,
        description: profile?.tagline ?? profile?.description ?? null,
        keywords: profile?.keywords ?? [],
        // A clinic shouldn't have to upload the same photo twice: when no
        // thumbnail is set, the first banner is the card image.
        thumbnailUrl: profile?.thumbnail_url ?? profile?.images?.[0] ?? null,
        // The whole list, not just the match: the card shows the chosen
        // treatment's price, and the detail screen shows the rest.
        treatmentItems: (profile?.treatment_items ?? []) as unknown[],
        reviewCount: stat?.count ?? 0,
        ratingAvg: stat?.avg ?? null,
        // Tier 0 sorts first.
        tier: offersChosen ? 0 : profile != null ? 1 : 2,
      };
    });

    decorated.sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;
      // Within the platform tiers, better-reviewed clinics first. Outside them
      // there are no reviews, so Kakao's order carries.
      if (a.tier < 2) {
        const ar = a.ratingAvg ?? 0;
        const br = b.ratingAvg ?? 0;
        if (ar !== br) return br - ar;
        if (a.reviewCount !== b.reviewCount) return b.reviewCount - a.reviewCount;
      }
      return a.kakaoRank - b.kakaoRank;
    });

    res.json({ places: decorated.map(({ kakaoRank, tier, ...rest }) => rest) });
  } catch (err) {
    respondKakaoFailure(res, err, "facilities/search");
  }
});

/** GET /api/mobile/hospital-profiles/summary?placeIds=a,b,c — public batch.
 *  Card-summary data for the results list (thumbnail, keywords, rating,
 *  treatment items) keyed by kakao place id, so the list enriches every card
 *  in one round-trip instead of N. Only published profiles are returned. */
router.get("/hospital-profiles/summary", async (req, res) => {
  const raw = typeof req.query.placeIds === "string" ? req.query.placeIds : "";
  const ids = raw.split(",").map((s) => s.trim()).filter(Boolean).slice(0, 50);
  if (ids.length === 0) {
    res.json({ profiles: {} });
    return;
  }
  const [profiles, ratings] = await Promise.all([
    prisma.hospital_profile.findMany({
      where: { kakao_place_id: { in: ids }, status: "published" },
    }),
    prisma.hospital_review.groupBy({
      by: ["kakao_place_id"],
      where: { kakao_place_id: { in: ids }, status: "visible" },
      _avg: { rating: true },
      _count: { _all: true },
    }),
  ]);
  const ratingByPlace = new Map(ratings.map((r) => [r.kakao_place_id, r]));
  const out: Record<string, unknown> = {};
  for (const p of profiles) {
    const r = ratingByPlace.get(p.kakao_place_id);
    out[p.kakao_place_id] = {
      thumbnailUrl: p.thumbnail_url,
      keywords: p.keywords,
      treatmentItems: p.treatment_items ?? [],
      verified: p.verified,
      ratingAvg: r?._avg.rating ?? null,
      reviewCount: r?._count._all ?? 0,
    };
  }
  res.json({ profiles: out });
});

/** GET /api/mobile/hospital-profile/:kakaoPlaceId — public.
 *  Returns the admin/partner-managed marketing profile (banner, description,
 *  gallery) for a finder hospital, keyed to its Kakao place id. 404 when the
 *  hospital hasn't set one up (the app then just shows the basic info). */
router.get("/hospital-profile/:kakaoPlaceId", optionalMobileAuth, async (req, res) => {
  const placeId = String(req.params.kakaoPlaceId);
  const profile = await prisma.hospital_profile.findUnique({
    where: { kakao_place_id: placeId },
    include: {
      notices: {
        where: { published: true },
        // Pinned first, then newest — a clinic pins the thing it wants read.
        orderBy: [{ pinned: "desc" }, { created_at: "desc" }],
        take: 20,
      },
    },
  });
  if (profile == null || profile.status !== "published") {
    res.status(404).json({ error: "no profile", code: "not_found" });
    return;
  }
  const agg = await prisma.hospital_review.aggregate({
    where: { kakao_place_id: placeId, status: "visible" },
    _avg: { rating: true },
    _count: { _all: true },
  });
  // 연동 병원 여부는 뱃지("eyelog 연동")용이다 — 이 병원 데이터가 자동으로
  // 들어온다는 뜻이라 부모에게는 병원이 스스로 쓴 어떤 문구보다 강한 신호다.
  const eyelogLinked = profile.hospital_id != null;
  // 후기 작성 자격은 그것만으로는 부족하다. 실제로 그 병원에 다니는 아이의
  // 부모여야 등록이 통과한다(POST가 그렇게 검사한다). 여기서 같은 기준으로
  // 계산하지 않으면 자격 없는 사람에게 "후기 작성" 버튼을 보여주고 눌렀을 때
  // 403으로 돌려보내게 된다.
  const viewerId = req.mobileUser?.sub;
  const reviewable =
    viewerId != null &&
    profile.hospital_id != null &&
    (await prisma.child_hospital_link.findFirst({
      where: {
        hospital_id: profile.hospital_id,
        status: "active",
        parent_child_link: { user_id: viewerId },
      },
      select: { id: true },
    })) != null;
  res.json({
    kakaoPlaceId: profile.kakao_place_id,
    name: profile.name,
    tagline: profile.tagline,
    description: profile.description,
    detailBlocks: profile.detail_blocks ?? null,
    bannerImageUrl: profile.banner_image_url,
    thumbnailUrl: profile.thumbnail_url ?? profile.images[0] ?? null,
    images: profile.images,
    phone: profile.phone,
    address: profile.address,
    keywords: profile.keywords,
    treatmentCategories: profile.treatment_categories ?? [],
    treatmentItems: profile.treatment_items ?? [],
    verified: profile.verified,
    bookingUrl: profile.booking_url,
    reviewable,
    // Null when the clinic hasn't filled them in; the app hides the section
    // rather than showing an empty table.
    openingHours: profile.opening_hours ?? null,
    doctors: profile.doctors ?? null,
    notices: profile.notices.map((n) => ({
      id: n.id,
      title: n.title,
      body: n.body,
      kind: n.kind,
      pinned: n.pinned,
      createdAt: n.created_at.toISOString(),
    })),
    eyelogLinked,
    ratingAvg: agg._avg.rating,
    reviewCount: agg._count._all,
  });
});

/** GET /api/mobile/hospital-profile/:kakaoPlaceId/reviews — public list. */
router.get("/hospital-profile/:kakaoPlaceId/reviews", optionalMobileAuth, async (req, res) => {
  const placeId = String(req.params.kakaoPlaceId);
  const notBlocked = await authorBlockFilter(req.mobileUser?.sub);
  const reviews = await prisma.hospital_review.findMany({
    where: {
      kakao_place_id: placeId,
      status: "visible",
      ...notBlocked,
    },
    orderBy: [{ created_at: "desc" }],
    take: 100,
  });
  const me = req.mobileUser?.sub;
  // 작성자 이름은 첫 글자만. 후기가 실제 사람의 글이라는 신호는 필요한데,
  // 진료 기록과 붙어 있는 글이라 전체 이름은 노출할 것이 아니다.
  const authors = await prisma.user.findMany({
    where: { id: { in: [...new Set(reviews.map((r) => r.user_id))] } },
  });
  const nameById = new Map(
    authors.map((u) => [u.id, maskName(u.nickname)]),
  );
  res.json({
    reviews: reviews.map((r) => ({
      id: r.id,
      rating: r.rating,
      content: r.content,
      images: r.images,
      createdAt: r.created_at.toISOString(),
      isMine: me != null && r.user_id === me,
      // 차단은 글이 아니라 사람을 막는 것이라 작성자 id가 필요하다.
      // 커뮤니티 작성자 DTO도 같은 값을 내보낸다.
      authorId: r.user_id,
      authorMasked: nameById.get(r.user_id) ?? "익명",
    })),
  });
});

/** "홍길동" → "홍**". 이름이 없으면 익명. */
function maskName(name: string | null): string {
  const trimmed = (name ?? "").trim();
  if (trimmed === "") return "익명";
  return trimmed[0] + "**";
}

const reviewBodySchema = zod.object({
  rating: zod.number().int().min(1).max(5),
  content: zod.string().min(1).max(2000),
  images: zod.array(zod.string().url()).max(10).optional(),
});

/** Verify the logged-in user was actually a patient at the hospital this
 *  profile is linked to (the only way we can trust "진료 환자만"). Returns the
 *  internal hospital_id on success, or null when not eligible. */
async function eligibleHospitalId(placeId: string, userId: string): Promise<string | null> {
  const profile = await prisma.hospital_profile.findUnique({
    where: { kakao_place_id: placeId },
  });
  if (profile == null || profile.hospital_id == null) return null;
  const link = await prisma.child_hospital_link.findFirst({
    where: {
      hospital_id: profile.hospital_id,
      status: "active",
      parent_child_link: { user_id: userId },
    },
  });
  return link == null ? null : profile.hospital_id;
}

/** POST /api/mobile/hospital-profile/:kakaoPlaceId/reviews — patients only. */
router.post(
  "/hospital-profile/:kakaoPlaceId/reviews",
  requireMobileAuth,
  async (req, res) => {
    const placeId = String(req.params.kakaoPlaceId);
    const parsed = reviewBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "invalid body", code: "bad_request" });
      return;
    }
    const userId = req.mobileUser!.sub;
    const hospitalId = await eligibleHospitalId(placeId, userId);
    if (hospitalId == null) {
      res.status(403).json({ error: "not a verified patient", code: "not_eligible" });
      return;
    }
    const d = parsed.data;
    let review;
    try {
      review = await prisma.hospital_review.create({
        data: {
          kakao_place_id: placeId,
          user_id: userId,
          hospital_id: hospitalId,
          rating: d.rating,
          content: d.content,
          images: d.images ?? [],
        },
      });
    } catch (e) {
      // Only a unique-constraint hit means "already reviewed" — anything else
      // is a real failure and must not be masked as a 409.
      if (e instanceof PrismaClientKnownRequestError && e.code === "P2002") {
        res.status(409).json({ error: "already reviewed", code: "duplicate" });
        return;
      }
      throw e;
    }
    res.status(201).json({ id: review.id });
  },
);

/* 후기 수정은 없다.
 *
 * 후기는 특정 시점의 진료 경험에 대한 진술이고, 나중에 내용을 바꿀 수 있으면
 * 그 진술이 언제의 것인지 읽는 사람이 알 수 없게 된다. 병원이 사후에 수정을
 * 요구할 여지도 생긴다. 고칠 것이 있으면 지우고 다시 쓴다(한 병원당 한 건).
 * 수정 엔드포인트는 그래서 두지 않는다 — 화면에 없더라도 열려 있으면 정책이
 * 아니라 장식이다. */

/** DELETE /api/mobile/hospital-profile/:kakaoPlaceId/reviews/:id — own review. */
router.delete(
  "/hospital-profile/:kakaoPlaceId/reviews/:id",
  requireMobileAuth,
  async (req, res) => {
    const id = String(req.params.id);
    const userId = req.mobileUser!.sub;
    const existing = await prisma.hospital_review.findUnique({ where: { id } });
    if (
      existing == null ||
      existing.user_id !== userId ||
      existing.kakao_place_id !== String(req.params.kakaoPlaceId)
    ) {
      res.sendStatus(404);
      return;
    }
    await prisma.hospital_review.delete({ where: { id } });
    res.sendStatus(204);
  },
);

/* ------------------------------------------------------------------ *
 * Treatment comparison (근시 치료법 비교)                              *
 *                                                                    *
 * GET /api/mobile/treatments — public. Single source of truth for the *
 * educational "myopia treatment comparison" content, shared by the    *
 * web portal and the app so the two never drift. Content is bilingual *
 * (ko/en); the client renders whichever matches its current language. *
 *                                                                    *
 * Ported verbatim from the web's former static file                   *
 * (myopia/src/data/treatments.ts). To edit copy, change it HERE and    *
 * both surfaces update.                                                *
 * ------------------------------------------------------------------ */

type TreatmentText = {
  title: string;
  shortDescription: string;
  longDescription: string;
  mechanism: string;
  efficacy: string;
};

type TreatmentItem = {
  id: string;
  emoji: string;
  imageUrl: string;
  ko: TreatmentText;
  en: TreatmentText;
};

const TREATMENTS: TreatmentItem[] = [
  {
    id: "atropine",
    emoji: "💧",
    imageUrl: "/atropine.png",
    en: {
      title: "Low Dose Atropine",
      shortDescription:
        "Eye drops that slow eye growth by affecting retinal and scleral signaling.",
      longDescription:
        "Low Dose Atropine is a pharmacological treatment used to control myopia progression. Unlike the high concentrations used for dilation (1%), low doses (0.01%, 0.05%) minimize side effects while maintaining efficacy. It is often the first line of defense for progressive myopia in children.",
      mechanism:
        "The exact mechanism is complex, but it is believed that atropine acts as a non-selective muscarinic antagonist. It does not control myopia by stopping accommodation (focusing) as previously thought. instead, it influences signaling pathways in the retina and choroid (the vascular layer of the eye). This signaling cascade ultimately instructs the sclera (the white outer coting) to reduce its remodeling and stretching, thereby slowing down the axial elongation of the eyeball.",
      efficacy:
        "Clinical trials like the LAMP (Low-concentration Atropine for Myopia Progression) study have shown profound results. 0.05% atropine has been shown to reduce myopia progression by approximately 67% compared to placebo over two years. Even 0.01% concentrations offer significant benefits, reducing progression by about 27-50% in various studies. It is particularly effective when started early.",
    },
    ko: {
      title: "저농도아트로핀",
      shortDescription:
        "망막과 공막의 신호전달에 작용하여 안구 성장을 늦추는 점안약입니다.",
      longDescription:
        "저농도아트로핀은 근시 진행을 조절하기 위해 사용되는 약물 치료입니다. 산동에 쓰이는 고농도(1%)와 달리, 저농도(0.01%, 0.05%)는 효과를 유지하면서 부작용을 최소화합니다. 소아의 진행성 근시에서 흔히 1차 치료로 사용됩니다.",
      mechanism:
        "정확한 기전은 복잡하지만, 아트로핀은 비선택적 무스카린 길항제로 작용하는 것으로 알려져 있습니다. 과거의 생각과 달리 조절(초점 맞추기)을 멈춰서 근시를 조절하는 것이 아니라, 망막과 맥락막(눈의 혈관층)의 신호전달 경로에 영향을 줍니다. 이 신호 전달이 결국 공막(눈의 흰 외막)의 재형성과 늘어남을 줄이도록 하여 안구의 축성 성장(안축장 증가)을 늦춥니다.",
      efficacy:
        "LAMP(저농도 아트로핀 근시 진행 억제) 연구와 같은 임상시험에서 뚜렷한 결과가 확인되었습니다. 0.05% 아트로핀은 2년간 위약 대비 근시 진행을 약 67% 줄이는 것으로 나타났습니다. 0.01% 농도도 여러 연구에서 진행을 약 27~50% 줄이는 유의한 효과를 보였습니다. 특히 조기에 시작할수록 효과적입니다.",
    },
  },
  {
    id: "dims",
    emoji: "👓",
    imageUrl: "/dims.png",
    en: {
      title: "DIMS Spectacles (MiYOSMART)",
      shortDescription:
        "Specialized eyeglass lenses with hundreds of honeycomb segments to reduce eye growth.",
      longDescription:
        "Defocus Incorporated Multiple Segments (DIMS) technology is a breakthrough in spectacle lens design. These lenses look like regular glasses but contain a central clear zone for sharp vision and a peripheral treatment zone with a honeycomb pattern of tiny lenslets.",
      mechanism:
        "DIMS lenses work on the principle of 'Peripheral Myopic Defocus'. In standard glasses, peripheral light often focuses behind the retina (hyperopic defocus), which stimulates the eye to grow longer to 'catch up' to the image. DIMS lenses project light in the mid-periphery in front of the retina (myopic defocus). This acts as a powerful 'stop signal' to the eye, inhibiting axial elongation while allowing the child to see clearly through the central optical zone.",
      efficacy:
        "Randomized controlled trials have demonstrated exceptional efficacy. Studies indicate that DIMS lenses can slow myopia progression by 52% and reduce axial length elongation by 62% on average compared to single-vision lenses. The effect is sustained over multiple years of wear, making it a highly effective non-invasive option.",
    },
    ko: {
      title: "DIMS안경 (MiYOSMART)",
      shortDescription:
        "수백 개의 벌집 모양 미세 렌즈 조각으로 안구 성장을 줄이는 특수 안경 렌즈입니다.",
      longDescription:
        "DIMS(Defocus Incorporated Multiple Segments) 기술은 안경 렌즈 설계의 획기적인 발전입니다. 겉보기에는 일반 안경과 같지만, 선명한 시력을 위한 중심부 투명 구역과 벌집 패턴의 미세 렌즈들이 배열된 주변부 치료 구역으로 구성됩니다.",
      mechanism:
        "DIMS 렌즈는 '주변부 근시성 흐림(Peripheral Myopic Defocus)' 원리로 작동합니다. 일반 안경에서는 주변부 빛이 망막 뒤에 초점을 맺는 경우가 많아(원시성 흐림) 눈이 상을 '따라잡기' 위해 더 길게 자라도록 자극받습니다. DIMS 렌즈는 중간 주변부의 빛을 망막 앞에 맺히게 하여(근시성 흐림) 안구 성장에 강력한 '정지 신호'를 보내고, 동시에 중심 광학부를 통해 선명하게 볼 수 있게 합니다.",
      efficacy:
        "무작위 대조 시험에서 우수한 효과가 입증되었습니다. 연구에 따르면 DIMS 렌즈는 단초점 렌즈 대비 근시 진행을 평균 52%, 안축장 증가를 62% 늦출 수 있습니다. 이 효과는 수년간 착용해도 유지되어, 매우 효과적인 비침습 치료 옵션입니다.",
    },
  },
  {
    id: "orthok",
    emoji: "🌙",
    imageUrl: "/orthok.png",
    en: {
      title: "Orthokeratology (Ortho-K)",
      shortDescription:
        "Rigid contact lenses worn overnight to reshape the cornea and correct vision.",
      longDescription:
        "Orthokeratology, or Ortho-K, involves wearing custom-designed rigid gas permeable contact lenses while sleeping. These lenses gently reshape the front surface of the eye (cornea) overnight, allowing the user to be glass-free during the day.",
      mechanism:
        "Ortho-K corrects myopia by flattening the central cornea, providing clear daytime vision. For myopia control, the key is the mid-peripheral fluid reservoir created by the lens shape. This steepens the mid-peripheral cornea, which, similar to DIMS, focuses peripheral light in front of the retina (peripheral myopic defocus). This optical signal suppresses the stimulus for eye growth.",
      efficacy:
        "Ortho-K is one of the most established methods for myopia control. It consistently demonstrates a slowing of axial elongation by approximately 45-50% compared to spectacles. It is particularly beneficial for active children who want to be free of glasses during sports and daily activities.",
    },
    ko: {
      title: "드림렌즈",
      shortDescription:
        "밤에 착용하여 각막 형태를 교정해 시력을 회복시키는 하드 콘택트렌즈입니다.",
      longDescription:
        "드림렌즈(각막굴절교정렌즈, Ortho-K)는 수면 중에 맞춤 설계된 산소투과성 하드렌즈를 착용하는 치료입니다. 렌즈가 밤사이 눈의 앞면(각막)을 부드럽게 재형성하여 낮 동안 안경 없이 생활할 수 있게 합니다.",
      mechanism:
        "드림렌즈는 중심부 각막을 평평하게 만들어 낮 동안 선명한 시력을 제공합니다. 근시 억제의 핵심은 렌즈 형태가 만들어내는 중간 주변부의 눈물층입니다. 이로 인해 중간 주변부 각막이 가팔라지고, DIMS와 유사하게 주변부 빛을 망막 앞에 맺히게 하여(주변부 근시성 흐림) 안구 성장 자극을 억제합니다.",
      efficacy:
        "드림렌즈는 근시 억제에서 가장 오래 검증된 방법 중 하나입니다. 안경 대비 안축장 증가를 일관되게 약 45~50% 늦추는 것으로 보고됩니다. 특히 운동이나 일상생활에서 안경 없이 지내고 싶어 하는 활동적인 아이들에게 유용합니다.",
    },
  },
  {
    id: "halt",
    emoji: "✨",
    imageUrl: "/halt.png",
    en: {
      title: "HALT Technology (Stellest)",
      shortDescription:
        "Lenses with concentric rings of aspherical lenslets to create a volume of myopic defocus.",
      longDescription:
        "Highly Aspherical Lenslet Target (HALT) technology represents the newest generation of myopia control spectacle lenses. It uses a constellation of aspherical lenslets arranged in concentric rings.",
      mechanism:
        "Unlike DIMS which uses distinct focal points, HALT technology creates a 'Volume of Myopic Defocus'. The aspherical lenslets create a continuous signal of light in front of the retina that follows the curvature of the eye. This 3D volume of signal is hypothesized to be a stronger stop signal for eye growth than a single plane of defocus. It keeps the myopia control signal on the retina regardless of eye movement.",
      efficacy:
        "Clinical results for HALT lenses are impressive. A two-year clinical trial showed that when worn for at least 12 hours a day, HALT lenses slowed myopia progression by 67% and axial elongation by 60% compared to single-vision lenses. It is highly comparable to high-dose atropine in efficacy but without the side effects.",
    },
    ko: {
      title: "에실로 스텔리스트 렌즈",
      shortDescription:
        "비구면 미세 렌즈들을 동심원 고리로 배열하여 근시성 흐림의 입체 볼륨을 만드는 렌즈입니다.",
      longDescription:
        "HALT(Highly Aspherical Lenslet Target) 기술은 최신 세대의 근시 억제 안경 렌즈입니다. 동심원 고리 형태로 배열된 비구면 미세 렌즈들의 배열을 사용합니다.",
      mechanism:
        "뚜렷한 초점들을 사용하는 DIMS와 달리, HALT 기술은 '근시성 흐림의 입체 볼륨(Volume of Myopic Defocus)'을 만듭니다. 비구면 미세 렌즈들이 안구 곡률을 따라 망막 앞에 연속적인 빛 신호를 형성합니다. 이 3차원 신호 볼륨은 단일 평면의 흐림보다 더 강한 성장 정지 신호로 작용하는 것으로 추정되며, 눈이 움직여도 근시 억제 신호가 망막 위에 유지됩니다.",
      efficacy:
        "임상 결과는 인상적입니다. 2년 임상시험에서 하루 12시간 이상 착용 시 단초점 렌즈 대비 근시 진행을 67%, 안축장 증가를 60% 늦추는 것으로 나타났습니다. 효과 면에서 고농도 아트로핀에 필적하면서도 그 부작용이 없습니다.",
    },
  },
];

// GET /api/mobile/treatments — bilingual treatment comparison content.
router.get("/treatments", (_req, res) => {
  res.json({ items: TREATMENTS });
});

export default router;

/** 검사용. 하루 한도는 눈으로 확인할 수 없어(청구서에서만 드러난다)
 *  scripts/check-chat-quota.ts 가 이 두 함수를 직접 부른다. */
export const __chatTestHooks = { checkAndCountUsage, kstToday, cleanOcr };
