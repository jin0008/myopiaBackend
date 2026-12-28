import crypto from "crypto";
import { lockedMessage, lockedMinutesLeft, noteLoginFailure, noteLoginSuccess } from "../lib/loginLock";
import fs from "fs";
import path from "path";
import express from "express";
import bcrypt from "bcrypt";
import multer from "multer";
import zod from "zod";
import { Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import { findPlaces } from "../lib/placeSearch";
import {
} from "../lib/kakaoPlaces";
import { validationBody, validationMessage } from "../lib/validationError";
import { partnerRequired, signPartnerToken } from "../lib/partnerAuth";
import { siteAdminRequired } from "../lib/middlewares";
import { AD_SLOTS } from "../lib/adSlots";
import {
  RegionUnknown,
  adsInRegion,
  at,
  linkedFacility,
  regionOf,
} from "../services/promotionSlots";
import { monthlyAmount } from "../lib/pricing";
import { endOfTerm, extendTerm, kstDateString, kstDayStart } from "../lib/promotionTerm";
import {
  assertTicket,
  issueCode,
  verifyCode,
  VerificationError,
} from "../services/emailVerification";
import { ADMIN_URL, PARTNER_ORIGIN, alertAdmin, escapeHtml, isEmailConfigured, sendEmail } from "../services/email";

const router = express.Router();

/** Generous for a clinic page, but bounded — an unbounded array lets one
 *  request store a document of any size. */
const MAX_DETAIL_BLOCKS = 100;

/** Ten is a carousel; beyond that nobody swipes and the page just gets heavy. */
const MAX_BANNERS = 10;

// Shared with hospital_profile.ts's uploads (served publicly there at
// /api/hospital-profile/uploads/:filename), so we don't duplicate the serve
// route — partner uploads just land in the same directory.
const UPLOAD_DIR = path.join(__dirname, "../../uploads/hospital-profiles");
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const PUBLIC_ORIGIN = "https://myopiamanage.org";

// Whitelist raster extensions only. mimetype is client-spoofable, and these
// files are served back by extension (res.sendFile) — allowing e.g. .svg/.html
// would let a spoofed upload be served as renderable content (stored XSS).
const ALLOWED_EXT = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif"]);

const MAX_UPLOAD_MB = 15;

/** multer 오류를 한국어 JSON으로. 기본 처리기는 HTML을 내보내서 클라이언트가
 *  메시지를 못 읽고 빈 알림창만 띄운다. */
function uploadErrorHandler(
  err: unknown,
  _req: express.Request,
  res: express.Response,
  next: express.NextFunction,
) {
  if (err instanceof multer.MulterError) {
    res.status(400).json({
      message:
        err.code === "LIMIT_FILE_SIZE"
          ? `사진 한 장은 ${MAX_UPLOAD_MB}MB까지 올릴 수 있습니다. 크기를 줄여 다시 시도해 주세요.`
          : "사진을 올리지 못했습니다.",
    });
    return;
  }
  next(err);
}

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (_req, file, cb) => {
      cb(null, `${crypto.randomUUID()}${path.extname(file.originalname).toLowerCase()}`);
    },
  }),
  // 병원이 올리는 건 대개 휴대폰 원본이라 5MB로는 자주 걸린다.
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, /^image\//.test(file.mimetype) && ALLOWED_EXT.has(ext));
  },
});

/* ---- partner-facing auth ---------------------------------------------- */

const signupSchema = zod.object({
  email: zod.string().email(),
  password: zod.string().min(8),
  contact_name: zod.string().min(1),
  /// 상호. 병원이면 병원명, 안경점이면 안경점 이름.
  hospital_name: zod.string().min(1),
  /// 안 보내면 병원이다. 안경점 가입이 생기기 전 화면이 아직 남아 있을 수
  /// 있고, 그 화면이 보내는 것은 언제나 병원이다.
  business_kind: zod.enum(["hospital", "optical"]).default("hospital"),
});

router.post("/signup", async (req, res) => {
  const parsed = signupSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ message: validationMessage(parsed.error) });
    return;
  }
  const d = parsed.data;
  const hash = await bcrypt.hash(d.password, 10);
  const account = await prisma.hospital_account
    .create({
      data: {
        email: d.email.toLowerCase(),
        password_hash: hash,
        contact_name: d.contact_name,
        hospital_name: d.hospital_name,
        business_kind: d.business_kind,
      },
    })
    .catch(() => null);
  if (account == null) {
    res.status(409).json({ message: "email already registered" });
    return;
  }
  res.status(201).json({ id: account.id, status: account.status });
});

const pwEmailSchema = zod.object({ email: zod.string().email() });
const pwCodeSchema = zod.object({
  email: zod.string().email(),
  code: zod.string().regex(/^[0-9]{6}$/),
});
const pwResetSchema = zod.object({
  email: zod.string().email(),
  verificationTicket: zod.string().nonempty(),
  password: zod.string().min(8),
});

/* ------------------------------------------------------------------ *
 * 비밀번호 재설정
 *
 * 병원이 비밀번호를 잊으면 지금까지는 방법이 없었다. 운영자가 DB 에서
 * 해시를 바꿔주는 것 말고는 길이 없었는데, 실제 병원이 들어오기 시작하면
 * 그 요청을 매번 사람이 받게 된다.
 * ------------------------------------------------------------------ */

/** POST /partner/password/send-code */
router.post("/password/send-code", async (req, res) => {
  const parsed = pwEmailSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ message: validationMessage(parsed.error) });
    return;
  }
  const email = parsed.data.email.toLowerCase();
  const account = await prisma.hospital_account.findUnique({ where: { email } });
  if (account == null) {
    res.status(404).json({ message: "가입되지 않은 이메일입니다." });
    return;
  }
  try {
    await issueCode(email, "partner_reset");
    res.status(202).json({ ok: true });
  } catch (e) {
    if (e instanceof VerificationError) {
      res.status(429).json({ message: e.message });
      return;
    }
    throw e;
  }
});

/** POST /partner/password/verify-code */
router.post("/password/verify-code", async (req, res) => {
  const parsed = pwCodeSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ message: validationMessage(parsed.error) });
    return;
  }
  const { email, code } = parsed.data;
  try {
    const ticket = await verifyCode(email.toLowerCase(), code, "partner_reset");
    res.json({ verificationTicket: ticket });
  } catch (e) {
    if (e instanceof VerificationError) {
      res.status(400).json({ message: e.message });
      return;
    }
    throw e;
  }
});

/** POST /partner/password/reset */
router.post("/password/reset", async (req, res) => {
  const parsed = pwResetSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ message: validationMessage(parsed.error) });
    return;
  }
  const d = parsed.data;
  const email = d.email.toLowerCase();
  try {
    assertTicket(d.verificationTicket, email, "partner_reset");
  } catch (e) {
    if (e instanceof VerificationError) {
      res.status(400).json({ message: e.message });
      return;
    }
    throw e;
  }
  const account = await prisma.hospital_account.findUnique({ where: { email } });
  if (account == null) {
    res.status(404).json({ message: "가입되지 않은 이메일입니다." });
    return;
  }
  await prisma.hospital_account.update({
    where: { id: account.id },
    data: {
      password_hash: await bcrypt.hash(d.password, 10),
      // 이 시각보다 먼저 발급된 토큰은 거절된다(partnerRequired).
      password_changed_at: new Date(),
      updated_at: new Date(),
    },
  });
  res.json({ ok: true });
});

router.post("/login", async (req, res) => {
  const email = typeof req.body?.email === "string" ? req.body.email.toLowerCase() : "";
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  const account = await prisma.hospital_account.findUnique({ where: { email } });
  if (account == null) {
    res.status(401).json({ message: "wrong email or password" });
    return;
  }
  // 잠긴 동안은 맞는 비밀번호도 받지 않는다(lib/loginLock).
  const left = await lockedMinutesLeft("hospital_account", account.id);
  if (left != null) {
    res.status(423).json({ message: lockedMessage(left) });
    return;
  }
  if (!(await bcrypt.compare(password, account.password_hash))) {
    await noteLoginFailure("hospital_account", account.id, email, req.ip);
    res.status(401).json({ message: "wrong email or password" });
    return;
  }
  await noteLoginSuccess("hospital_account", account.id);
  const { token, expiresIn } = signPartnerToken(account.id);
  // 업종을 함께 낸다. 로그인 뒤 어디로 보낼지가 여기서 갈리는데, 이것
  // 하나 때문에 /me 를 한 번 더 부르면 그 호출이 실패할 때 로그인까지
  // 실패한 것처럼 보인다 - 토큰은 이미 받아 둔 채로.
  res.json({
    token,
    expiresIn,
    status: account.status,
    businessKind: account.business_kind,
  });
});

router.get("/me", partnerRequired, async (req, res) => {
  const account = await prisma.hospital_account.findUnique({
    where: { id: req.partner!.sub },
  });
  if (account == null) {
    res.sendStatus(404);
    return;
  }
  // 묶인 가게의 상호도 함께 낸다. 번호만 주면 화면이 "내 가게가 맞나"를
  // 보여 줄 수 없다.
  let facility: { kind: string; key: string; name: string; address: string } | null = null;
  if (account.facility_kind != null && account.facility_key != null) {
    const f =
      account.facility_kind === "eye"
        ? await prisma.eye_clinic.findUnique({
            where: { ykiho: account.facility_key },
            select: { name: true, address: true },
          })
        : await prisma.optical_shop.findUnique({
            where: { license_no: account.facility_key },
            select: { name: true, address: true },
          });
    if (f != null) {
      facility = {
        kind: account.facility_kind,
        key: account.facility_key,
        name: f.name,
        address: f.address,
      };
    }
  }

  res.json({
    id: account.id,
    email: account.email,
    contactName: account.contact_name,
    hospitalName: account.hospital_name,
    businessKind: account.business_kind,
    status: account.status,
    facility,
  });
});

/* ---- partner manages their own profile -------------------------------- */

router.post("/profile/upload", partnerRequired, upload.single("image"), (req, res) => {
  if (!req.file) {
    res.status(400).json({ message: "no image file (or not an image)" });
    return;
  }
  res.status(201).json({
    url: `${PUBLIC_ORIGIN}/api/hospital-profile/uploads/${req.file.filename}`,
  });
});

/** POST /partner/profile/upload-many — several images in one go.
 *  Picking banner photos one file at a time is the slowest part of setting up
 *  a profile, and a clinic uploads them in batches. */
router.post(
  "/profile/upload-many",
  partnerRequired,
  upload.array("images", MAX_BANNERS),
  (req, res) => {
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    if (files.length === 0) {
      res.status(400).json({ message: "no image files (or not images)" });
      return;
    }
    res.status(201).json({
      urls: files.map(
        (f) => `${PUBLIC_ORIGIN}/api/hospital-profile/uploads/${f.filename}`,
      ),
    });
  },
);

router.get("/profile", partnerRequired, async (req, res) => {
  const profile = await prisma.hospital_profile.findFirst({
    where: { owner_account_id: req.partner!.sub },
  });
  res.json(profile);
});

const treatmentItemSchema = zod.object({
  category: zod.string().min(1),
  name: zod.string().min(1),
  normalPrice: zod.number().nullable().optional(),
  eventPrice: zod.number().nullable().optional(),
  description: zod.string().optional(),
});

// Partners set their own marketing fields, but NOT hospital_id or verified —
// those gate review eligibility and the trust badge, so they stay admin-only.
/** A day is either closed (null) or a range, optionally with a lunch break. */
const dayHoursSchema = zod
  .object({
    open: zod.string().regex(/^\d{2}:\d{2}$/),
    close: zod.string().regex(/^\d{2}:\d{2}$/),
    lunchStart: zod.string().regex(/^\d{2}:\d{2}$/).nullable().optional(),
    lunchEnd: zod.string().regex(/^\d{2}:\d{2}$/).nullable().optional(),
  })
  .nullable();

const openingHoursSchema = zod.object({
  mon: dayHoursSchema.optional(),
  tue: dayHoursSchema.optional(),
  wed: dayHoursSchema.optional(),
  thu: dayHoursSchema.optional(),
  fri: dayHoursSchema.optional(),
  sat: dayHoursSchema.optional(),
  sun: dayHoursSchema.optional(),
  /** Free text for the things a grid can't express (공휴일 휴진 등). */
  note: zod.string().max(200).optional(),
});

/** 의사 한 명. 이름만 필수 — 사진과 소개는 나중에 채워도 섹션이 성립한다. */
const doctorSchema = zod.object({
  name: zod.string().min(1).max(40),
  title: zod.string().max(60).nullable().optional(),
  photoUrl: zod.string().url().nullable().optional(),
  bio: zod.string().max(2000).nullable().optional(),
});
const MAX_DOCTORS = 20;

/** A blog-style body block: a paragraph or a picture, in order. */
const detailBlockSchema = zod.discriminatedUnion("type", [
  zod.object({ type: zod.literal("text"), text: zod.string().max(5000) }),
  zod.object({ type: zod.literal("image"), url: zod.string().url() }),
]);

const profileSchema = zod.object({
  kakao_place_id: zod.string().min(1),
  name: zod.string().min(1),
  description: zod.string().optional(),
  banner_image_url: zod.string().url().nullable().optional(),
  images: zod.array(zod.string().url()).max(MAX_BANNERS).optional(),
  tagline: zod.string().max(120).nullable().optional(),
  detail_blocks: zod.array(detailBlockSchema).max(MAX_DETAIL_BLOCKS).nullable().optional(),
  phone: zod.string().optional(),
  address: zod.string().optional(),
  thumbnail_url: zod.string().url().nullable().optional(),
  keywords: zod.array(zod.string()).optional(),
  treatment_categories: zod.array(zod.string()).optional(),
  treatment_items: zod.array(treatmentItemSchema).optional(),
  booking_url: zod.string().url().nullable().optional(),
  opening_hours: openingHoursSchema.nullable().optional(),
  doctors: zod.array(doctorSchema).max(MAX_DOCTORS).nullable().optional(),
  latitude: zod.number().min(-90).max(90).nullable().optional(),
  longitude: zod.number().min(-180).max(180).nullable().optional(),
});

// Upsert the partner's single profile. Published only once the account is
// approved; otherwise held as 'pending' (hidden from the app).
router.put("/profile", partnerRequired, async (req, res) => {
  const parsed = profileSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json(validationBody(parsed.error));
    return;
  }
  const account = await prisma.hospital_account.findUnique({
    where: { id: req.partner!.sub },
  });
  if (account == null) {
    res.sendStatus(404);
    return;
  }
  const status = account.status === "approved" ? "published" : "pending";
  const d = parsed.data;
  const existing = await prisma.hospital_profile.findFirst({
    where: { owner_account_id: account.id },
  });
  try {
    const data = {
      kakao_place_id: d.kakao_place_id,
      name: d.name,
      description: d.description,
      banner_image_url: d.banner_image_url ?? null,
      images: d.images ?? [],
      phone: d.phone,
      address: d.address,
      thumbnail_url: d.thumbnail_url ?? null,
      keywords: d.keywords ?? [],
      treatment_categories: d.treatment_categories ?? undefined,
      treatment_items: d.treatment_items ?? undefined,
      opening_hours: d.opening_hours ?? undefined,
      doctors: d.doctors ?? undefined,
      // undefined면 컬럼을 건드리지 않는다(doctors/opening_hours와 같은 규칙).
      // null로 두면 좌표를 안 보내는 오래된 화면이 저장할 때마다 기존 좌표를
      // 지운다 - 백엔드만 먼저 배포된 동안 열려 있던 탭이 정확히 그 경우다.
      latitude: d.latitude ?? undefined,
      longitude: d.longitude ?? undefined,
      tagline: d.tagline ?? null,
      detail_blocks: d.detail_blocks ?? undefined,
      booking_url: d.booking_url ?? null,
      status,
      owner_account_id: account.id,
      // 인증 승인 때 운영자가 고른 임상 병원. 파트너는 이 값을 못 보낸다 -
      // 후기 자격이 여기서 나오므로 스스로 켤 수 있으면 안 된다. 승인이
      // 프로필보다 먼저일 수 있어, 계정에 잡아 둔 것을 여기서 옮긴다.
      //
      // 계정에 없으면 칸을 건드리지 않는다(undefined). null 을 쓰면,
      // 운영자가 프로필 화면에서 손으로 고쳐 둔 연결을 병원이 프로필을
      // 저장하는 순간 지워 버린다 - 고치는 자리를 둔 뜻이 사라진다.
      hospital_id: account.eyelog_hospital_id ?? undefined,
      updated_at: new Date(),
    };
    const row = existing
      ? await prisma.hospital_profile.update({ where: { id: existing.id }, data })
      : await prisma.hospital_profile.create({ data });
    res.json(row);
  } catch {
    // kakao_place_id는 유니크다. 어드민이 온보딩용으로 먼저 만들어 둔 프로필이
    // 있으면 병원이 저장할 때 여기로 떨어진다 — 병원 잘못이 아니고, 관리자가
    // 소유권을 넘겨주면 해결된다. 그 사실을 알려주지 않으면 병원은 자기가
    // 뭘 잘못했는지 모른 채 막힌다.
    res.status(409).json({
      message:
        "이미 등록된 병원입니다. 관리자가 기존 프로필을 이 계정으로 넘겨드려야 수정할 수 있습니다.",
    });
  }
});

/* ---- site-admin approves partner accounts ----------------------------- */

router.get("/accounts", siteAdminRequired, async (_req, res) => {
  const rows = await prisma.hospital_account.findMany({
    orderBy: [{ created_at: "desc" }],
  });
  // Attach the profile each account claimed so the admin can verify the
  // claimed hospital (kakao place) actually matches the applicant before
  // approving — a partner can put any place_id on their profile, so this
  // manual check is the real guard against impersonation.
  const profiles = await prisma.hospital_profile.findMany({
    where: { owner_account_id: { in: rows.map((a) => a.id) } },
  });
  const byOwner = new Map(profiles.map((p) => [p.owner_account_id, p]));

  // 묶인 가게의 상호. 번호만 보이면 운영자도 맞게 묶였는지 알 수 없다.
  const [clinics, shops] = await Promise.all([
    prisma.eye_clinic.findMany({
      where: {
        ykiho: {
          in: rows.filter((a) => a.facility_kind === "eye" && a.facility_key != null).map((a) => a.facility_key!),
        },
      },
      select: { ykiho: true, name: true, address: true },
    }),
    prisma.optical_shop.findMany({
      where: {
        license_no: {
          in: rows.filter((a) => a.facility_kind === "optical" && a.facility_key != null).map((a) => a.facility_key!),
        },
      },
      select: { license_no: true, name: true, address: true },
    }),
  ]);
  const facilities = new Map<string, { name: string; address: string }>([
    ...clinics.map((c) => [`eye:${c.ykiho}`, { name: c.name, address: c.address }] as const),
    ...shops.map((sh) => [`optical:${sh.license_no}`, { name: sh.name, address: sh.address }] as const),
  ]);

  res.json(
    rows.map((a) => {
      const p = byOwner.get(a.id);
      const f =
        a.facility_key != null
          ? facilities.get(`${a.facility_kind}:${a.facility_key}`)
          : undefined;
      return {
        businessKind: a.business_kind,
        facilityKind: a.facility_kind,
        facilityKey: a.facility_key,
        brands: a.brands,
        facilityName: f?.name ?? null,
        facilityAddress: f?.address ?? null,
        id: a.id,
        email: a.email,
        contactName: a.contact_name,
        hospitalName: a.hospital_name,
        status: a.status,
        createdAt: a.created_at.toISOString(),
        claimedPlaceId: p?.kakao_place_id ?? null,
        claimedName: p?.name ?? null,
      };
    }),
  );
});

const statusSchema = zod.object({ status: zod.enum(["approved", "rejected", "pending"]) });

router.patch("/accounts/:id", siteAdminRequired, async (req, res) => {
  const parsed = statusSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ message: validationMessage(parsed.error) });
    return;
  }
  const id = String(req.params.id);

  // 안경원은 업체를 묶기 전에 승인할 수 없다.
  //
  // 병원에게 승인은 "프로필이 앱에 뜬다"는 뜻이라 연결과 별개로 의미가
  // 있다. 안경원은 프로필이 없어서, 승인만 해 두면 아무 일도 일어나지
  // 않는다. 그런데 운영자에게는 승인이 마지막 단계로 보이니 거기서 손을
  // 뗀다 - 파트너는 승인 메일을 받고 들어와 프리미엄 화면에서 막힌다.
  // 안경원에게 승인은 곧 업체 확인이므로, 둘을 한 번에 하게 한다.
  const before = await prisma.hospital_account.findUnique({
    where: { id },
    select: { business_kind: true, facility_key: true },
  });
  if (before == null) {
    res.sendStatus(404);
    return;
  }
  if (
    parsed.data.status === "approved" &&
    before.business_kind === "optical" &&
    before.facility_key == null
  ) {
    res.status(400).json({
      error: "facility required",
      code: "facility_required",
      message:
        "안경원은 실제 업체를 연결한 뒤에 승인할 수 있습니다. 연결하지 않으면 프리미엄을 신청할 수 없습니다.",
    });
    return;
  }

  const account = await prisma.hospital_account
    .update({ where: { id }, data: { status: parsed.data.status, updated_at: new Date() } })
    .catch(() => null);
  if (account == null) {
    res.sendStatus(404);
    return;
  }
  // Approving/rejecting flips the visibility of their profile too.
  const profileStatus = parsed.data.status === "approved" ? "published" : "pending";
  await prisma.hospital_profile.updateMany({
    where: { owner_account_id: id },
    data: { status: profileStatus, updated_at: new Date() },
  });
  res.json({ id: account.id, status: account.status });
});

/**
 * 고정 공지는 병원당 하나. 상세 화면 맨 위에 하나만 올라가는 자리라 여러 개를
 * 고정할 수 있으면 무엇이 보일지 병원이 예측할 수 없다.
 */
async function unpinOthers(profileId: string, keepNoticeId: string) {
  await prisma.hospital_notice.updateMany({
    where: { profile_id: profileId, pinned: true, id: { not: keepNoticeId } },
    data: { pinned: false },
  });
}

/* ---- 프로필 소유권 이관 ------------------------------------------------ *
 *
 * 온보딩은 어드민이 30여 곳을 미리 채우는 것으로 시작한다 — 병원 한 곳마다
 * 가입을 시키고 기다리면 시작 자체가 안 된다. 그런데 kakao_place_id가
 * 유니크라, 나중에 그 병원이 파트너로 가입하면 자기 프로필을 만들 수 없고
 * (409) 어드민이 만들어 둔 행에도 접근할 수 없다. 병원은 자기 공지 하나
 * 올리려고 계속 우리에게 연락해야 한다.
 *
 * 그래서 승인 시점에 소유권을 넘긴다. 주인이 없는 프로필만 넘길 수 있다 —
 * 이미 다른 계정이 쓰고 있는 프로필을 가져가는 것은 탈취다.
 * ----------------------------------------------------------------------- */
const handoverSchema = zod.object({ profile_id: zod.string().uuid() });

router.post("/accounts/:id/claim-profile", siteAdminRequired, async (req, res) => {
  const parsed = handoverSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ message: validationMessage(parsed.error) });
    return;
  }
  const accountId = String(req.params.id);
  const account = await prisma.hospital_account.findUnique({ where: { id: accountId } });
  if (account == null) {
    res.sendStatus(404);
    return;
  }
  // 한 계정이 프로필 여러 개를 갖는 구조가 아니다. 이미 있으면 무엇을
  // 넘기려는 것인지가 불분명하므로 거절한다.
  const existing = await prisma.hospital_profile.findFirst({
    where: { owner_account_id: accountId },
  });
  if (existing != null) {
    res.status(409).json({ message: "이 계정은 이미 프로필을 갖고 있습니다." });
    return;
  }
  const profile = await prisma.hospital_profile.findUnique({
    where: { id: parsed.data.profile_id },
  });
  if (profile == null) {
    res.status(404).json({ message: "프로필을 찾을 수 없습니다." });
    return;
  }
  if (profile.owner_account_id != null) {
    res.status(409).json({ message: "이미 다른 계정이 관리 중인 프로필입니다." });
    return;
  }
  const updated = await prisma.hospital_profile.update({
    where: { id: profile.id },
    data: {
      owner_account_id: accountId,
      // 승인된 계정에 넘기는 것이면 바로 노출된다. 아직 심사 중이면 프로필도
      // 같이 기다린다 - 승인 라우트가 같은 규칙을 쓴다.
      status: account.status === "approved" ? "published" : "pending",
      updated_at: new Date(),
    },
  });
  res.json({ id: updated.id, owner_account_id: updated.owner_account_id });
});

/** 주인이 없는 프로필 목록 — 승인 화면에서 넘길 대상을 고르는 데 쓴다. */
/**
 * PUT /partner/accounts/:id/facility — 이 계정이 실제로 어느 업체인지 정한다.
 *
 * 가입 폼의 상호는 자유 입력이라 누구나 남의 상호를 칠 수 있다. 운영자가
 * 사업자등록증이나 통화로 확인한 뒤 명부의 실제 업체를 지정한다.
 *
 * 프로필은 카카오 장소로, 광고는 심평원 번호로 식별된다. 그 둘을 잇는
 * 일이라 사람이 한 번 해야 한다 - 계정이 정말 그 가게인지는 서류나 통화로
 * 확인할 수밖에 없다.
 *
 * 이제 묶는 것은 인증 심사만 한다. 여기서는 푸는 것만 한다 - key 를 비우면
 * 연결이 풀린다. 서류 없이 묶는 길이 남아 있으면 인증 절차를 만든 뜻이
 * 절반 사라진다. 화면에서 버튼만 치우고 이 라우트를 열어 두면 그 길은
 * 여전히 있는 것이다.
 */
router.put("/accounts/:id/facility", siteAdminRequired, async (req, res) => {
  const id = String(req.params.id);
  const key = String(req.body?.key ?? "").trim();

  if (key !== "") {
    res.status(400).json({
      error: "linking moved to verification",
      code: "use_verification",
      message:
        "업체 연결은 인증 심사에서 서류를 확인한 뒤에만 할 수 있습니다. 여기서는 해제만 됩니다.",
    });
    return;
  }

  // 없는 계정이면 update 가 P2025 로 터져 500 이 된다. 운영자에게는
  // "그런 계정이 없다"가 맞는 말이다.
  const gone = await prisma.hospital_account.updateMany({
    where: { id },
    data: { facility_kind: null, facility_key: null, updated_at: new Date() },
  });
  if (gone.count !== 1) {
    res.sendStatus(404);
    return;
  }
  res.sendStatus(204);
});

/**
 * POST /partner/accounts/:id/verification-reminder — 업체 인증 안내 메일.
 *
 * 가입만 하고 인증 신청을 내지 않은 업체가 있다. 예전 가입 완료 문구가
 * "연락드립니다"여서 연락을 기다리는 곳이 많다. 운영자가 골라서 보낸다 -
 * 자동으로 돌리면 오래된 계정 전부에 한꺼번에 나간다.
 *
 * 메일을 기다린다. 운영자가 눌렀는데 안 나갔으면 알아야 한다.
 */
router.post("/accounts/:id/verification-reminder", siteAdminRequired, async (req, res) => {
  const id = String(req.params.id);
  const account = await prisma.hospital_account.findUnique({ where: { id } });
  if (account == null) {
    res.sendStatus(404);
    return;
  }
  if (account.facility_key != null) {
    res.status(409).json({ message: "이미 인증된 업체입니다." });
    return;
  }
  const pending = await prisma.facility_verification.count({
    where: { account_id: id, status: "pending" },
  });
  if (pending > 0) {
    res.status(409).json({ message: "이미 인증 신청이 들어와 있습니다. 인증 심사에서 처리해 주세요." });
    return;
  }
  if (!isEmailConfigured()) {
    res.status(503).json({ message: "메일 서버가 설정되지 않아 보낼 수 없습니다." });
    return;
  }

  const optical = account.business_kind === "optical";
  const loginUrl = PARTNER_ORIGIN + "/partner/login";
  await sendEmail(
    [account.email],
    "[마이오닥] 업체 인증을 신청해 주세요",
    `<p>${escapeHtml(account.contact_name)}님, 안녕하세요. 마이오닥입니다.</p>
     <p>${escapeHtml(account.hospital_name)} 파트너 가입이 완료되었습니다.
        다음 단계로 <b>업체 인증</b>을 신청해 주셔야 ${
          optical ? "프리미엄 노출을 신청하실 수 있습니다" : "병원 프로필이 앱에 노출됩니다"
        }.</p>
     <ol>
       <li>파트너 페이지에 로그인합니다.</li>
       <li>'업체 인증하러 가기'를 누릅니다.</li>
       <li>내 ${optical ? "안경원" : "병원"}을 찾고 ${
         optical
           ? "안경업소 개설등록증 또는 사업자등록증"
           : "의료기관 개설신고증명서 또는 사업자등록증"
       }을 올립니다.</li>
       <li>'인증 신청'을 누르면 확인 후 승인해 드립니다.</li>
     </ol>
     <p><a href="${loginUrl}">파트너 페이지 로그인하기</a></p>
     <p style="color:#6b7280">올리신 서류는 운영자만 열람하며, 확인 외의 용도로 쓰이지 않습니다.</p>`,
  );
  res.sendStatus(204);
});

/**
 * PATCH /partner/accounts/:id/brands — 취급 브랜드를 고친다.
 *
 * 인증 심사에서 한 번 정하면 그만이었다. 그런데 안경원이 나중에 다른
 * 렌즈를 들여올 수도, 그만 취급할 수도 있다. 다시 신청하는 길은 막혀
 * 있어(이미 인증된 계정) 바꿀 방법이 없었다.
 *
 * 파트너가 아니라 운영자가 고친다. 상표라 취급하지 않는 곳에 붙으면
 * 허위 표시가 된다 - 스스로 켤 수 있으면 안 된다는 규칙은 그대로다.
 */
router.patch("/accounts/:id/brands", siteAdminRequired, async (req, res) => {
  const parsed = zod.object({ brands: brandsField }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ message: validationMessage(parsed.error) });
    return;
  }
  const id = String(req.params.id);
  const account = await prisma.hospital_account.findUnique({
    where: { id },
    select: { business_kind: true },
  });
  if (account == null) {
    res.sendStatus(404);
    return;
  }
  if (account.business_kind !== "optical") {
    res.status(400).json({
      error: "optical only",
      code: "optical_only",
      message: "근시조절 렌즈 브랜드는 안경원에만 붙습니다.",
    });
    return;
  }
  await prisma.hospital_account.update({
    where: { id },
    data: { brands: parsed.data.brands ?? [], updated_at: new Date() },
  });
  res.sendStatus(204);
});

/**
 * DELETE /partner/accounts/:id — 계정을 지운다.
 *
 * 지우는 길이 없어서, 테스트하다 만 계정이나 잘못 가입한 계정이 업체를
 * 영영 쥐고 있었다. 한 업체에 계정 하나라, 같은 병원이 다시 가입하면
 * "다른 계정이 이미 이 업체에 연결되어 있습니다"에서 막힌다.
 *
 * 딸린 것들의 처리가 각각 다르다.
 *
 *  - 인증 신청 · 프리미엄 신청: 함께 지운다(Cascade). 서류 파일도 지운다 -
 *    사업자등록증을 주인 없이 남겨 둘 이유가 없다.
 *  - 진행 중인 광고: 남긴다(SetNull). 돈을 받은 기간까지는 나가야 한다.
 *  - 프로필: 지우지 않는다. 주인만 비운다 - 앱에 떠 있는 병원 정보가
 *    계정 하나 지웠다고 사라지면 안 된다. 그 병원이 다시 가입하면
 *    운영자가 프로필을 넘겨준다(unclaimed-profiles).
 */
router.delete("/accounts/:id", siteAdminRequired, async (req, res) => {
  const id = String(req.params.id);
  const account = await prisma.hospital_account.findUnique({
    where: { id },
    select: { id: true },
  });
  if (account == null) {
    res.sendStatus(404);
    return;
  }

  // 파일은 트랜잭션 밖에서 지운다. 행이 지워졌는지부터 확실히 하고,
  // 파일은 그다음이다 - 반대로 하면 롤백됐을 때 서류만 사라진다.
  const docs = await prisma.facility_verification.findMany({
    where: { account_id: id },
    select: { doc_files: true },
  });

  await prisma.$transaction(async (tx) => {
    // hospital_profile 에는 외래키가 없어 계정을 지워도 따라오지 않는다.
    // 비워 두지 않으면 어느 계정 것이었는지 모르는 id 만 남는다.
    await tx.hospital_profile.updateMany({
      where: { owner_account_id: id },
      data: { owner_account_id: null, updated_at: new Date() },
    });
    await tx.hospital_account.delete({ where: { id } });
  });

  for (const d of docs) {
    for (const f of d.doc_files) {
      fs.unlink(path.join(VERIFY_DIR, path.basename(f)), () => {});
    }
  }
  res.sendStatus(204);
});

router.get("/unclaimed-profiles", siteAdminRequired, async (_req, res) => {
  const rows = await prisma.hospital_profile.findMany({
    where: { owner_account_id: null },
    orderBy: [{ name: "asc" }],
    select: { id: true, name: true, address: true, kakao_place_id: true },
  });
  res.json({ profiles: rows });
});

router.use(uploadErrorHandler);

/* ---- site-admin manages paid placement -------------------------------- *
 *                                                                         *
 * 등급은 관리자만 켠다. 파트너가 스스로 올릴 수 있으면 돈을 내지 않고도      *
 * 프리미엄이 된다 - verified 배지를 관리자 전용으로 둔 것과 같은 이유다.     *
 * ----------------------------------------------------------------------- */

const promotionSchema = zod.object({
  /** "eye" 면 심평원 요양기호, "optical" 이면 지자체 인허가번호. */
  kind: zod.enum(["eye", "optical"]),
  key: zod.string().trim().min(1).max(64),
  tier: zod.enum(["premium"]),
  /** YYYY-MM-DD. 끝나는 날은 그날 끝까지 유효하게 잡는다. */
  startsOn: zod.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endsOn: zod.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  accountId: zod.string().uuid().optional(),
  note: zod.string().trim().max(200).optional(),
});

/** GET /partner/facilities?q=... — 광고 걸 업체를 이름으로 찾는다.
 *
 *  번호를 손으로 옮겨 적게 했더니 25자짜리 인허가번호에서 앞 네 글자가
 *  빠진 채 저장되는 일이 났다. 등록은 성공한 것처럼 보이고 광고만 안
 *  나간다. 고르게 하면 그 실수가 아예 생기지 않는다. */
/** 이름·주소로 명부를 뒤진다. 운영자와 파트너가 같은 것을 고르므로 한
 *  군데서 만든다 - 따로 두면 한쪽에만 보이는 업체가 생긴다. */
async function facilitiesByName(q: string) {
  // 폐업한 곳은 새로 고르지 못한다. 반대로 이미 광고가 걸린 곳의 상호를
  // 되찾는 조회(in: keys)에서는 감추지 않는다 - 거기서 빠지면 운영자
  // 화면에 번호만 남아 무엇이 폐업했는지 알 수 없다.
  if (q.replace(/\s+/g, "").length < 2) return [];
  // 낱말마다 이름이나 주소 어딘가에 있어야 한다. "연세안과" 하나로는 전국
  // 수십 곳이 걸린다 - "연세안과 신정동"처럼 동네를 붙여 좁힌다.
  //
  // 띄어쓰기는 보지 않는다. 명부의 주소는 "신정중앙로 103" 인데 사람은
  // "신정중앙로103" 으로 친다. 양쪽 다 공백을 빼고 맞춘다 - 그래서 Prisma 의
  // contains 대신 replace() 를 쓰는 SQL 이다.
  const words = q.split(/\s+/).filter((w) => w !== "");
  // LIKE 의 %, _ 는 글자로 취급한다. 안 막으면 "_" 하나로 전부 걸린다.
  const pat = (w: string) => `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const cond = Prisma.join(
    words.map(
      (w) =>
        Prisma.sql`(replace(name, ' ', '') ILIKE ${pat(w)} OR replace(address, ' ', '') ILIKE ${pat(w)})`,
    ),
    " AND ",
  );
  const [clinics, shops] = await Promise.all([
    prisma.$queryRaw<{ ykiho: string; name: string; address: string }[]>`
      SELECT ykiho, name, address FROM eye_clinic
      WHERE closed_at IS NULL AND ${cond} LIMIT 2000`,
    prisma.$queryRaw<{ license_no: string; name: string; address: string }[]>`
      SELECT license_no, name, address FROM optical_shop
      WHERE closed_at IS NULL AND ${cond} LIMIT 2000`,
  ]);
  return [
    ...rankByName(
      clinics.map((c) => ({ kind: "eye" as const, key: c.ykiho, name: c.name, address: c.address })),
      words[0],
    ),
    ...rankByName(
      shops.map((sh) => ({ kind: "optical" as const, key: sh.license_no, name: sh.name, address: sh.address })),
      words[0],
    ),
  ];
}

/** 업종마다 이만큼까지 보여 준다. "안과"처럼 넓게 치면 수천 곳이라 끝이 있어야 한다.
 *  화면은 이 수가 꽉 차면 "동네를 붙여 좁혀 보세요"라고 안내한다. */
export const FACILITY_SEARCH_LIMIT = 200;

/** 상호가 첫 낱말과 같은 곳 → 그것으로 시작하는 곳 → 포함하는 곳 → 주소만 맞는 곳.
 *  띄어쓰기는 보지 않는다. FACILITY_SEARCH_LIMIT 곳까지. */
function rankByName<T extends { name: string }>(rows: T[], word: string): T[] {
  const w = word.replace(/\s+/g, "").toLowerCase();
  const score = (name: string) => {
    const n = name.replace(/\s+/g, "").toLowerCase();
    return n === w ? 0 : n.startsWith(w) ? 1 : n.includes(w) ? 2 : 3;
  };
  return [...rows]
    .sort((a, b) => score(a.name) - score(b.name) || a.name.localeCompare(b.name, "ko"))
    .slice(0, FACILITY_SEARCH_LIMIT);
}

/** 운영자가 광고를 걸 업체를 찾는다. */
router.get("/facilities", siteAdminRequired, async (req, res) => {
  res.json(await facilitiesByName(String(req.query.q ?? "").trim()));
});


/* ---- 업체 인증 --------------------------------------------------------
 *
 * 가입 폼의 상호는 자유 입력이다. 누구나 "서울삼성안과"라고 적고 그
 * 병원의 카카오 장소를 고를 수 있었고, 승인 버튼은 상태만 바꿀 뿐
 * 무엇을 근거로 승인했는지 아무 데도 남기지 않았다.
 *
 * 여기서 서류를 받는다. 가게는 신청자가 명부에서 고르고, 운영자는
 * 서류의 상호·주소가 고른 가게와 같은지만 대조한다. 승인이 곧 계정과
 * 업체의 1:1 연결이다.
 */

// 사업자등록증·개설신고증명서가 들어온다. 배너 사진과 같은 곳에 두면
// 안 된다 - 그쪽은 파일명만 알면 누구나 받아가는 공개 경로다.
const VERIFY_DIR = path.join(__dirname, "../../uploads/verification");
fs.mkdirSync(VERIFY_DIR, { recursive: true });

const VERIFY_EXT = new Set([".jpg", ".jpeg", ".png", ".webp", ".pdf"]);
const MAX_DOCS = 3;

const verifyUpload = multer({
  storage: multer.diskStorage({
    destination: VERIFY_DIR,
    filename: (_req, file, cb) => {
      cb(null, `${crypto.randomUUID()}${path.extname(file.originalname).toLowerCase()}`);
    },
  }),
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, VERIFY_EXT.has(ext) && (/^image\//.test(file.mimetype) || file.mimetype === "application/pdf"));
  },
});

/** 업종에 맞는 명부만 돌려준다. 안경원 사장에게 안과가 섞여 나오면
 *  고를 수 없는 것을 고르게 된다 - 승인 단계에서 어차피 막힌다. */
router.get("/my-facilities", partnerRequired, async (req, res) => {
  const account = await prisma.hospital_account.findUnique({
    where: { id: req.partner!.sub },
    select: { business_kind: true },
  });
  const want = account?.business_kind === "optical" ? "optical" : "eye";
  const rows = await facilitiesByName(String(req.query.q ?? "").trim());
  res.json(rows.filter((r) => r.kind === want));
});

function verificationDTO(v: {
  id: string;
  kind: string;
  key: string;
  facility_name: string;
  doc_files: string[];
  eyelog_code: string | null;
  brands: string[];
  status: string;
  note: string | null;
  review_note: string | null;
  reviewed_at: Date | null;
  created_at: Date;
}) {
  return {
    id: v.id,
    kind: v.kind,
    key: v.key,
    facilityName: v.facility_name,
    docCount: v.doc_files.length,
    eyelogCode: v.eyelog_code,
    brands: v.brands,
    status: v.status,
    note: v.note,
    reviewNote: v.review_note,
    reviewedAt: v.reviewed_at?.toISOString() ?? null,
    createdAt: v.created_at.toISOString(),
  };
}

/** 내 인증 상태. 이미 연결됐으면 신청할 것이 없다. */
router.get("/verification", partnerRequired, async (req, res) => {
  const [account, latest] = await Promise.all([
    prisma.hospital_account.findUnique({
      where: { id: req.partner!.sub },
      select: { business_kind: true, facility_kind: true, facility_key: true },
    }),
    prisma.facility_verification.findFirst({
      where: { account_id: req.partner!.sub },
      orderBy: { created_at: "desc" },
    }),
  ]);
  res.json({
    businessKind: account?.business_kind ?? "hospital",
    verified: account?.facility_key != null,
    request: latest == null ? null : verificationDTO(latest),
  });
});

/**
 * 받아 주는 브랜드.
 *
 * 자유 입력으로 두지 않는다 - 상표라 표기가 흔들리면("스텔레스트",
 * "Stellest 렌즈") 같은 브랜드가 여러 개로 갈리고, 로고를 붙일 수도 없다.
 * 늘어나면 여기에 더한다.
 */
const BRANDS = ["miyosmart", "stellest"] as const;

/**
 * 브랜드 목록을 받는 칸.
 *
 * multipart 는 같은 이름이 한 번만 오면 문자열, 여러 번 오면 배열로 준다.
 * 배열만 받으면 하나만 고른 신청이 400 으로 거절된다 - 둘 다 고르면 되고
 * 하나만 고르면 안 되는 꼴이다.
 */
const brandsField = zod.preprocess(
  (v) => (typeof v === "string" ? [v] : v),
  zod.array(zod.enum(BRANDS)).max(BRANDS.length).optional(),
);

const verifySchema = zod.object({
  key: zod.string().trim().min(1),
  note: zod.string().trim().max(500).optional(),
  /// 마이오피아(아이로그)를 쓰는 병원만 적는다. 운영자가 명부에서 고를 때
  /// 맞춰 보는 값이지, 이것으로 자동 연결하지는 않는다.
  eyelogCode: zod.string().trim().max(50).optional(),
  /// 안경원이 고른 취급 브랜드.
  brands: brandsField,
});

/**
 * 인증을 신청한다.
 *
 * 업종은 신청서가 정하지 않는다 - 계정이 가입할 때 고른 것을 쓴다.
 * 서류 없이 받지 않는다. 서류가 없으면 운영자가 대조할 것이 없고,
 * 그러면 예전처럼 "확인했다고 치고" 누르는 자리로 돌아간다.
 */
router.post(
  "/verification",
  partnerRequired,
  verifyUpload.array("docs", MAX_DOCS),
  async (req, res) => {
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];

    // multer 는 이 핸들러에 닿기 전에 디스크에 쓴다. 아래 어느 검사에서든
    // 튕기면 파일만 남는데, 어느 신청에도 안 걸려 있어 나중에 무엇을
    // 지워도 되는지 아무도 모른다. 사업자등록증이 그렇게 쌓이면 안 된다.
    const discard = () => {
      for (const f of files) fs.unlink(path.join(VERIFY_DIR, f.filename), () => {});
    };
    const fail = (code: number, body: Record<string, unknown>) => {
      discard();
      res.status(code).json(body);
    };

    const parsed = verifySchema.safeParse(req.body);
    if (!parsed.success) {
      fail(400, { message: validationMessage(parsed.error) });
      return;
    }
    if (files.length === 0) {
      fail(400, {
        error: "documents required",
        code: "documents_required",
        message: "사업자등록증 등 확인할 수 있는 서류를 한 장 이상 올려 주세요.",
      });
      return;
    }

    const account = await prisma.hospital_account.findUnique({
      where: { id: req.partner!.sub },
      select: { business_kind: true, facility_key: true, email: true, hospital_name: true },
    });
    if (account == null) {
      discard();
      res.sendStatus(404);
      return;
    }
    if (account.facility_key != null) {
      fail(409, {
        error: "already verified",
        code: "already_verified",
        message: "이미 업체 확인이 끝난 계정입니다.",
      });
      return;
    }

    const kind = account.business_kind === "optical" ? "optical" : "eye";
    const exists =
      kind === "eye"
        ? await prisma.eye_clinic.findUnique({
            where: { ykiho: parsed.data.key },
            select: { name: true },
          })
        : await prisma.optical_shop.findUnique({
            where: { license_no: parsed.data.key },
            select: { name: true },
          });
    if (exists == null) {
      fail(404, {
        error: "facility not found",
        code: "facility_not_found",
        message: "명부에서 찾을 수 없는 업체입니다. 다시 골라 주세요.",
      });
      return;
    }

    try {
      const row = await prisma.facility_verification.create({
        data: {
          account_id: req.partner!.sub,
          kind,
          key: parsed.data.key,
          // 명부의 이름을 쓴다. 신청자가 적어 낸 이름은 오타가 섞인다.
          facility_name: exists.name,
          doc_files: files.map((f) => f.filename),
          note: parsed.data.note ?? null,
          eyelog_code: parsed.data.eyelogCode ?? null,
          // 업종이 정한다. 병원이 보내도 받지 않는다 - 안경 렌즈 브랜드다.
          brands: kind === "optical" ? (parsed.data.brands ?? []) : [],
        },
      });
      res.status(201).json(verificationDTO(row));

      // 승인할 사람이 관리자 페이지를 매일 열어 보지 않아도 되게 알린다.
      void alertAdmin(
        `[마이오닥 업체 인증 신청] ${exists.name} (${kind === "optical" ? "안경원" : "안과"})`,
        `<p>새 업체 인증 신청이 들어왔습니다.</p>
         <table cellpadding="4">
           <tr><td>업종</td><td>${kind === "optical" ? "안경원" : "안과"}</td></tr>
           <tr><td>업체(명부)</td><td><b>${escapeHtml(exists.name)}</b></td></tr>
           <tr><td>가입 이름</td><td>${escapeHtml(account.hospital_name)}</td></tr>
           <tr><td>계정 이메일</td><td>${escapeHtml(account.email)}</td></tr>
           <tr><td>첨부 서류</td><td>${files.length}개</td></tr>
           ${parsed.data.note ? `<tr><td>메모</td><td>${escapeHtml(parsed.data.note)}</td></tr>` : ""}
         </table>
         <p>서류를 확인하고 승인하면 그 업체에 결제가 열립니다.</p>
         <p><a href="${ADMIN_URL}/verifications">관리자 페이지에서 승인하기</a></p>`,
        account.email,
      );
    } catch (e) {
      // 대기 중 신청은 계정당 하나(부분 유니크 인덱스).
      discard();
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        res.status(409).json({
          error: "already pending",
          code: "already_pending",
          message: "이미 심사를 기다리는 신청이 있습니다.",
        });
        return;
      }
      throw e;
    }
  },
);

// multer 오류(용량 초과 등)를 한국어 JSON으로. 에러 핸들러는 자기보다
// 앞에 등록된 라우트만 잡으므로, 위의 업로드 라우트 뒤에 한 번 더 건다.
router.use(uploadErrorHandler);

/* ---- 인증 심사 (운영자) ---------------------------------------------- */

/** 심사할 신청 목록. 기다리는 것이 위로 온다. */
router.get("/verifications", siteAdminRequired, async (_req, res) => {
  const rows = await prisma.facility_verification.findMany({
    orderBy: [{ created_at: "desc" }],
    take: 200,
    include: {
      account: {
        select: { id: true, hospital_name: true, contact_name: true, email: true, business_kind: true },
      },
    },
  });
  res.json(
    rows.map((r) => ({
      ...verificationDTO(r),
      docFiles: r.doc_files,
      account: {
        id: r.account.id,
        hospitalName: r.account.hospital_name,
        contactName: r.account.contact_name,
        email: r.account.email,
        businessKind: r.account.business_kind,
      },
    })),
  );
});

/**
 * 제출 서류를 연다. 운영자만.
 *
 * 내려받게 한다(attachment). 브라우저가 열어 주면 편하지만, 올린 것이
 * 실제로 무엇인지는 확장자가 보장하지 않는다.
 */
router.get("/verifications/:id/docs/:name", siteAdminRequired, async (req, res) => {
  const name = path.basename(String(req.params.name));
  // 신청에 실제로 딸린 파일만 내준다. 디렉터리에 있는 아무 파일이나
  // 이름으로 꺼낼 수 있으면, 남의 사업자등록증이 이름 하나로 새어 나간다.
  const row = await prisma.facility_verification.findUnique({
    where: { id: String(req.params.id) },
    select: { doc_files: true },
  });
  if (row == null || !row.doc_files.includes(name)) {
    res.sendStatus(404);
    return;
  }
  res.download(path.join(VERIFY_DIR, name), name, (err) => {
    if (err && !res.headersSent) res.sendStatus(404);
  });
});

const reviewSchema = zod.object({
  action: zod.enum(["approve", "reject"]),
  reviewNote: zod.string().trim().max(500).optional(),
  /// 운영자가 확인한 취급 브랜드. 신청자가 고른 것을 그대로 두지 않는다 -
  /// 상표라 취급하지 않는 곳에 붙으면 허위 표시가 된다.
  brands: brandsField,
  /// 승인할 때 함께 정한다. 비우면 "아이로그 안 씀"이다.
  ///
  /// 예전에는 "병원 프로필 관리 → 관리자 설정"에 따로 있었다. 서류를 보는
  /// 자리와 떨어져 있어 운영자가 빼먹었고, 병원은 후기가 왜 안 되는지
  /// 알 수 없었다.
  eyelogHospitalId: zod.string().uuid().nullable().optional(),
});

/**
 * 심사한다. 승인하면 그 자리에서 계정에 업체를 묶는다 - 승인과 연결이
 * 따로면 운영자가 승인만 하고 손을 떼고, 파트너는 승인된 줄 알고
 * 들어와 막힌다.
 */
router.post("/verifications/:id/review", siteAdminRequired, async (req, res) => {
  const parsed = reviewSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ message: validationMessage(parsed.error) });
    return;
  }
  // 반려는 이유가 있어야 한다. 파트너 화면에 그대로 보이는데 비어 있으면
  // 무엇을 고쳐 다시 내야 하는지 알 수 없다.
  if (parsed.data.action === "reject" && !parsed.data.reviewNote) {
    res.status(400).json({
      error: "review note required",
      code: "review_note_required",
      message: "반려 사유를 적어 주세요. 파트너 화면과 메일에 그대로 나갑니다.",
    });
    return;
  }

  const id = String(req.params.id);
  const row = await prisma.facility_verification.findUnique({ where: { id } });
  if (row == null) {
    res.sendStatus(404);
    return;
  }

  // 없는 병원을 묶으면 체크는 붙는데 후기 자격은 아무에게도 안 생긴다.
  // 업체 번호를 명부에서 확인하는 것과 같은 이유다.
  const wantEyelog = parsed.data.eyelogHospitalId;
  if (wantEyelog != null) {
    const exists = await prisma.hospital.findUnique({
      where: { id: wantEyelog },
      select: { id: true },
    });
    if (exists == null) {
      res.status(404).json({
        error: "hospital not found",
        code: "eyelog_hospital_not_found",
        message: "그런 병원이 없습니다. 목록에서 다시 골라 주세요.",
      });
      return;
    }
  }
  if (row.status !== "pending") {
    res.status(409).json({
      error: "already reviewed",
      code: "already_reviewed",
      message: "이미 처리된 신청입니다.",
    });
    return;
  }

  if (parsed.data.action === "reject") {
    await prisma.facility_verification.update({
      where: { id },
      data: {
        status: "rejected",
        review_note: parsed.data.reviewNote ?? null,
        reviewed_at: new Date(),
        reviewed_by: req.authSession!.user_id,
        updated_at: new Date(),
      },
    });
    res.json({ id, status: "rejected" });
    void notifyReviewResult(row.account_id, row.kind, row.facility_name, "rejected", parsed.data.reviewNote);
    return;
  }

  try {
    await prisma.$transaction(async (tx) => {
      await tx.facility_verification.update({
        where: { id },
        data: {
          status: "approved",
          review_note: parsed.data.reviewNote ?? null,
          reviewed_at: new Date(),
          reviewed_by: req.authSession!.user_id,
          updated_at: new Date(),
        },
      });
      // 운영자가 고른 임상 병원. 안경원에는 해당이 없다.
      const eyelogId =
        row.kind === "eye" ? (parsed.data.eyelogHospitalId ?? null) : null;
      await tx.hospital_account.update({
        where: { id: row.account_id },
        data: {
          facility_kind: row.kind,
          facility_key: row.key,
          eyelog_hospital_id: eyelogId,
          // 안경 렌즈 브랜드라 안경원에만 붙는다.
          brands: row.kind === "optical" ? (parsed.data.brands ?? []) : [],
          // 업체 확인이 곧 승인이다. 병원도 치료탭 노출을 따로 승인받지
          // 않는다 - 두 번째 승인은 처음 한 번만 보고(승인 뒤 고친 내용은
          // 그대로 나간다), 운영자는 "승인했는데 왜 대기 중이냐"를 들었다.
          // 내용은 운영팀이 수시로 보고 이상하면 내린다(관리자 → 파트너 계정).
          status: "approved",
          updated_at: new Date(),
        },
      });
      // 이미 프로필을 만들어 둔 계정이면 그 자리에도 옮긴다. 아직 없으면
      // 계정에만 남고, 프로필을 저장하는 순간 따라간다(PUT /profile).
      //
      // "연동 안 함"으로 고친 경우도 여기서 지워야 한다 - 계정만 비우고
      // 프로필을 그대로 두면 앱에는 체크가 계속 붙어 있다.
      //
      // 승인과 함께 미리 써 둔 프로필도 앱에 내보낸다(계정 승인과 같은 일).
      if (row.kind === "eye") {
        await tx.hospital_profile.updateMany({
          where: { owner_account_id: row.account_id },
          data: { hospital_id: eyelogId, status: "published", updated_at: new Date() },
        });
      }
    });
  } catch (e) {
    // 한 가게에 계정 하나.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      res.status(409).json({
        error: "taken",
        code: "facility_taken",
        message: "다른 계정이 이미 이 업체에 연결되어 있습니다.",
      });
      return;
    }
    throw e;
  }
  res.json({ id, status: "approved" });
  void notifyReviewResult(row.account_id, row.kind, row.facility_name, "approved");
});

/**
 * 심사 결과를 업체에 알린다. 기다리지 않는다.
 *
 * 알리지 않으면 업체는 "심사 중"을 보고 나가 다시 들어오지 않는다. 승인된
 * 줄도, 반려 사유도 모른 채 멈춘다. 심사는 이미 DB 에 들어갔으니 메일이
 * 실패해도 되돌리지 않는다 - 파트너 화면에서 결과가 보인다.
 */
async function notifyReviewResult(
  accountId: string,
  kind: string,
  facilityName: string,
  result: "approved" | "rejected",
  reviewNote?: string,
): Promise<void> {
  try {
    const account = await prisma.hospital_account.findUnique({ where: { id: accountId } });
    if (account == null) return;
    const e = escapeHtml;
    const optical = kind === "optical";
    const greet = `<p>${e(account.contact_name)}님, 안녕하세요. 마이오닥입니다.</p>`;
    if (result === "approved") {
      await sendEmail(
        [account.email],
        "[마이오닥] 업체 인증이 승인되었습니다",
        `${greet}
         <p><b>${e(facilityName)}</b> 업체 인증이 승인되었습니다.</p>
         <p>${optical ? "이제 파트너 페이지에서 프리미엄 노출을 신청하실 수 있습니다." : "병원 프로필이 앱에 노출됩니다. 파트너 페이지에서 프로필을 확인해 주세요."}</p>
         <p><a href="${PARTNER_ORIGIN}/partner/login">파트너 페이지 로그인하기</a></p>`,
      );
    } else {
      await sendEmail(
        [account.email],
        "[마이오닥] 업체 인증 신청이 반려되었습니다",
        `${greet}
         <p><b>${e(facilityName)}</b> 업체 인증 신청이 반려되었습니다.</p>
         <p><b>반려 사유</b><br/>${e(reviewNote ?? "")}</p>
         <p>사유를 확인하신 뒤 파트너 페이지의 '업체 인증'에서 다시 신청하실 수 있습니다.</p>
         <p><a href="${PARTNER_ORIGIN}/partner/login">파트너 페이지 로그인하기</a></p>`,
      );
    }
  } catch (err) {
    console.error("심사 결과 메일 실패", err);
  }
}


/* ---- 광고 문의 (가입한 파트너) -------------------------------------------
 *
 * 로그인 없는 광고 문의(/ad-inquiry, 안내 페이지)와 같은 표에 쌓는다. 운영자는
 * 관리자 → 광고 문의 한 곳에서 본다. 업체명·담당자·이메일은 계정에서 채워,
 * 파트너는 무엇을 원하는지와 연락처만 적는다.
 */
const INQUIRY_PRODUCTS = {
  banner: "앱 배너 광고",
  premium: "치료 탭·찾기 상단 노출",
  other: "기타",
} as const;

const partnerInquirySchema = zod.object({
  product: zod.enum(["banner", "premium", "other"]),
  phone: zod.string().trim().min(9).max(30),
  memo: zod.string().trim().min(1).max(1000),
});

router.post("/inquiry", partnerRequired, async (req, res) => {
  const parsed = partnerInquirySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ message: "연락처와 문의 내용을 확인해 주세요." });
    return;
  }
  const account = await prisma.hospital_account.findUnique({
    where: { id: req.partner!.sub },
    select: { email: true, hospital_name: true, contact_name: true, business_kind: true },
  });
  if (account == null) {
    res.sendStatus(404);
    return;
  }
  const product = INQUIRY_PRODUCTS[parsed.data.product];
  const kind = account.business_kind === "optical" ? "optical" : "eye";
  await prisma.ad_inquiry.create({
    data: {
      kind,
      org: account.hospital_name,
      contact_name: account.contact_name,
      phone: parsed.data.phone,
      email: account.email,
      // 문의 종류를 앞에 붙여 둔다. 표에 칸을 늘리지 않고 관리자 목록에서 바로 읽힌다.
      memo: `[파트너 · ${product}] ${parsed.data.memo}`,
      // 가입할 때 이용약관과 개인정보 수집에 동의한 파트너다.
      agreed_at: new Date(),
    },
  });
  res.status(201).json({ ok: true });

  const e = escapeHtml;
  void alertAdmin(
    `[마이오닥 광고 문의] ${account.hospital_name} (파트너 · ${product})`,
    `<p>가입한 파트너가 광고를 문의했습니다.</p>
     <table cellpadding="4">
       <tr><td>문의 종류</td><td><b>${product}</b></td></tr>
       <tr><td>업체</td><td><b>${e(account.hospital_name)}</b> (${kind === "optical" ? "안경원" : "안과"})</td></tr>
       <tr><td>담당자</td><td>${e(account.contact_name)}</td></tr>
       <tr><td>연락처</td><td>${e(parsed.data.phone)}</td></tr>
       <tr><td>이메일</td><td>${e(account.email)}</td></tr>
       <tr><td>내용</td><td>${e(parsed.data.memo).replace(/\n/g, "<br />")}</td></tr>
     </table>
     <p>이 메일에 <b>답장</b>하면 ${e(account.email)} 로 바로 갑니다.</p>
     <p><a href="${ADMIN_URL}/ad-inquiries">관리자 페이지에서 보기</a></p>`,
    account.email,
  );
});

/* ---- 프리미엄 신청 ------------------------------------------------------
 *
 * 파트너가 신청하고 운영자가 허락하면 광고가 걸린다. 결제는 아직 없다 -
 * 승인이 곧 결제 확인 자리다. 나중에 결제창이 들어오면 "승인"이 "입금
 * 확인"으로 바뀌고 나머지 흐름은 그대로 쓴다.
 */

/** 이미 처리된 신청. 트랜잭션 밖으로 알리려고 쓴다. */
class AlreadyReviewed extends Error {}

const promotionRequestSchema = zod.object({
  // 가게는 받지 않는다. 계정에 묶인 것을 쓴다.
  startsOn: zod.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  months: zod.number().int().min(1).max(12),
  note: zod.string().trim().max(500).optional(),
});

/** DATE 칸에 넣을 값. 날짜만 담는 칸이라 시각이 붙으면 시간대에 따라
 *  하루가 밀린다 - KST 자정을 넣으면 UTC 서버에서는 전날로 저장된다.
 *  달력의 그 날을 그대로 담으려면 UTC 자정이어야 한다. */
function dateOnly(day: string): Date {
  return new Date(`${day}T00:00:00Z`);
}

function requestToDTO(r: {
  id: string;
  kind: string;
  key: string;
  facility_name: string;
  starts_on: Date;
  months: number;
  status: string;
  note: string | null;
  review_note: string | null;
  reviewed_at: Date | null;
  created_at: Date;
}) {
  return {
    id: r.id,
    kind: r.kind,
    key: r.key,
    facilityName: r.facility_name,
    startsOn: r.starts_on.toISOString().slice(0, 10),
    months: r.months,
    status: r.status,
    note: r.note,
    reviewNote: r.review_note,
    reviewedAt: r.reviewed_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
  };
}

/** 파트너가 프리미엄을 신청한다. */
router.post("/promotion-requests", partnerRequired, async (req, res) => {
  const parsed = promotionRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "bad request", code: "bad_request" });
    return;
  }
  const b = parsed.data;

  // 가게는 신청서가 정하지 않는다. 운영자가 계정에 묶어 둔 것을 쓴다.
  //
  // 예전에는 신청할 때 고르게 했는데, 그러면 남의 가게로 신청할 수 있고 -
  // 더 나쁘게는, 처리 대기 중인 신청이 시설당 하나뿐이라 남의 가게로
  // 걸어만 두어도 진짜 주인이 신청하지 못한다.
  const account = await prisma.hospital_account.findUnique({
    where: { id: req.partner!.sub },
    select: { facility_kind: true, facility_key: true },
  });
  const kind = account?.facility_kind;
  const key = account?.facility_key;
  if (kind == null || key == null) {
    // 409 가 아니라 403 이다. 409 는 "이미 기다리는 신청이 있다"에 쓰고
    // 있는데, 둘 다 409 면 화면이 둘을 가릴 수 없어 엉뚱한 안내를 한다.
    res.status(403).json({ error: "facility not linked", code: "facility_not_linked" });
    return;
  }

  // 묶인 번호가 명부에 남아 있는지 본다. 명부는 주기적으로 다시 받으므로
  // 폐업 등으로 사라졌을 수 있다.
  const exists =
    kind === "eye"
      ? await prisma.eye_clinic.findUnique({ where: { ykiho: key }, select: { name: true } })
      : await prisma.optical_shop.findUnique({ where: { license_no: key }, select: { name: true } });
  if (exists == null) {
    res.status(404).json({ error: "facility not found", code: "facility_not_found" });
    return;
  }

  try {
    const row = await prisma.promotion_request.create({
      data: {
        account_id: req.partner!.sub,
        kind,
        key,
        // 명부의 이름을 쓴다. 신청자가 적어 낸 이름은 오타가 섞인다.
        facility_name: exists.name,
        starts_on: dateOnly(b.startsOn),
        months: b.months,
        note: b.note ?? null,
      },
    });
    res.status(201).json(requestToDTO(row));
  } catch (e) {
    // 처리되지 않은 신청은 시설당 하나뿐이다(부분 유니크 인덱스). 같은
    // 곳을 두 번 신청하면 운영자가 같은 건을 두 번 승인하게 된다.
    if (
      e instanceof Prisma.PrismaClientKnownRequestError &&
      e.code === "P2002"
    ) {
      res.status(409).json({
        error: "already pending",
        code: "already_pending",
      });
      return;
    }
    throw e;
  }
});

/** 파트너가 자기 신청 내역을 본다. */
router.get("/promotion-requests/mine", partnerRequired, async (req, res) => {
  const rows = await prisma.promotion_request.findMany({
    where: { account_id: req.partner!.sub },
    orderBy: [{ created_at: "desc" }],
  });
  res.json(rows.map(requestToDTO));
});

/** 파트너가 아직 처리되지 않은 신청을 거둬들인다. */
router.delete("/promotion-requests/:id", partnerRequired, async (req, res) => {
  const row = await prisma.promotion_request.findUnique({
    where: { id: String(req.params.id) },
  });
  // 남의 신청인지 없는 신청인지 구분해 주지 않는다. 구분해 주면 남의
  // 신청 id 를 넣어 보는 것만으로 있는지 없는지 알 수 있다.
  if (row == null || row.account_id !== req.partner!.sub) {
    res.sendStatus(404);
    return;
  }
  if (row.status !== "pending") {
    res.status(409).json({ error: "already reviewed", code: "already_reviewed" });
    return;
  }
  await prisma.promotion_request.update({
    where: { id: row.id },
    data: { status: "cancelled", updated_at: new Date() },
  });
  res.sendStatus(204);
});

/** 운영자가 신청을 훑는다. 처리할 것이 먼저 온다. */
router.get("/promotion-requests", siteAdminRequired, async (req, res) => {
  const status = String(req.query.status ?? "");
  const rows = await prisma.promotion_request.findMany({
    where: status !== "" ? { status } : undefined,
    orderBy: [{ created_at: "desc" }],
    include: {
      account: { select: { id: true, hospital_name: true, email: true, contact_name: true } },
    },
  });
  res.json(
    rows.map((r) => ({
      ...requestToDTO(r),
      accountId: r.account.id,
      accountName: r.account.hospital_name,
      accountEmail: r.account.email,
      contactName: r.account.contact_name,
    })),
  );
});

/**
 * 운영자가 허락한다. 여기서 광고가 생긴다.
 *
 * 돈이 붙은 길은 결제(payment.ts)다. 여기는 무료 제휴나 보상처럼 사람이
 * 손으로 걸어 주는 길이다.
 *
 * 상품은 하나다. 걸어 주는 순간 그 동은 이 가게 것이 된다.
 */
router.post("/promotion-requests/:id/approve", siteAdminRequired, async (req, res) => {
  const id = String(req.params.id);
  const reviewNote =
    typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 500) || null : null;

  // 동을 알아내고 자리를 보는 일은 트랜잭션 밖에서 한다. 카카오에 묻는
  // HTTP 호출이 섞여 있어, 트랜잭션 안에 두면 느린 응답 하나가 Prisma 기본
  // 제한(5초)을 넘겨 승인 자체를 되돌린다. 커넥션도 그동안 붙잡는다.
  //
  // 여기 확인은 운영자에게 미리 알리는 용도다. 둘을 실제로 막는 자는 DB
  // 유니크(kind, region_code)이고, 아래 P2002 로 걸린다.
  const pending = await prisma.promotion_request.findUnique({ where: { id } });
  if (pending == null || pending.status !== "pending") {
    res.status(409).json({ error: "already reviewed", code: "already_reviewed" });
    return;
  }
  const me = await at(pending.kind === "eye" ? "eye" : "optical", pending.key);
  if (me == null) {
    // 번호가 명부에 없다. 자리가 찬 것과 다른 일이라 다른 말을 해야 한다 -
    // 아니면 운영자가 있지도 않은 경쟁 광고를 찾아 헤맨다.
    res.status(404).json({
      error: "facility not found",
      code: "facility_not_found",
      message: "명부에서 이 번호의 업체를 찾을 수 없습니다. 번호를 확인해 주세요.",
    });
    return;
  }
  let region: { code: string; name: string };
  try {
    region = await regionOf(me.lat, me.lng);
    const taken = await adsInRegion(me.kind, region.code, me.key);
    if (taken.length >= AD_SLOTS) {
      res.status(409).json({
        error: "region taken",
        code: "region_taken",
        message: "같은 동에 이미 노출 중인 곳이 있어 승인할 수 없습니다.",
      });
      return;
    }
  } catch (e) {
    if (e instanceof RegionUnknown) {
      // 동을 모르면 걸어 주지 않는다. 모르는 채로 걸면 같은 동에 둘이 걸린다.
      res.status(503).json({
        error: "region unknown",
        code: "region_unknown",
        message: "행정동을 확인하지 못해 승인할 수 없습니다. 잠시 후 다시 시도해 주세요.",
      });
      return;
    }
    throw e;
  }

  try {
    await prisma.$transaction(async (tx) => {
      // 신청을 먼저 집어 든다. 바깥에서 상태를 읽고 여기까지 오는 사이에
      // 다른 창에서 먼저 승인했을 수 있고, 두 번 승인되면 기간이 두 번
      // 이어 붙어 받은 돈보다 오래 나간다. 상태를 조건에 넣은 갱신이
      // 성공한 쪽만 계속 간다.
      const claimed = await tx.promotion_request.updateMany({
        where: { id, status: "pending" },
        data: {
          status: "approved",
          reviewed_at: new Date(),
          review_note: reviewNote,
          updated_at: new Date(),
        },
      });
      if (claimed.count !== 1) throw new AlreadyReviewed();

      const row = await tx.promotion_request.findUniqueOrThrow({ where: { id } });
      const startsOn = row.starts_on.toISOString().slice(0, 10);
      const startsAt = kstDayStart(startsOn);

      // 이미 광고가 걸린 곳이면 기간을 이어 붙인다. 덮어쓰면 남은 기간이
      // 사라져 돈을 낸 만큼 나가지 않는다.
      //
      // 반대로 지난 광고가 남아 있는 곳이면 시작일도 함께 새로 잡는다.
      // 끝나는 날만 미루면 옛 시작일이 그대로 남아, 광고가 없던 사이
      // 기간까지 살아 있는 것으로 계산된다 - 돈을 안 받은 달에 광고가
      // 나간다.
      const existing = await tx.facility_promotion.findUnique({
        where: { kind_key: { kind: row.kind, key: row.key } },
      });
      const stillRunning = existing != null && existing.ends_at > startsAt;

      await tx.facility_promotion.upsert({
        where: { kind_key: { kind: row.kind, key: row.key } },
        create: {
          kind: row.kind,
          key: row.key,
          region_code: region.code,
          region_name: region.name,
          starts_at: startsAt,
          ends_at: endOfTerm(startsOn, row.months),
          account_id: row.account_id,
          note: row.note,
        },
        update: {
          region_code: region.code,
          region_name: region.name,
          starts_at: stillRunning ? existing!.starts_at : startsAt,
          ends_at: stillRunning
            ? extendTerm(existing!.ends_at, row.months)
            : endOfTerm(startsOn, row.months),
          // 계정을 다시 맞춰 둔다. 이 고리가 있어야 파트너가 자기 숫자를 본다.
          account_id: row.account_id,
          updated_at: new Date(),
        },
      });
    });
  } catch (e) {
    // 위에서 봤는데도 걸렸다면 그 사이에 누가 같은 동을 샀다는 뜻이다.
    // 마지막 자는 DB 다.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      res.status(409).json({
        error: "region taken",
        code: "region_taken",
        message: "같은 동에 이미 노출 중인 곳이 있어 승인할 수 없습니다.",
      });
      return;
    }
    if (e instanceof AlreadyReviewed) {
      // 없는 신청인지 이미 처리된 신청인지는 운영자에게는 같은 말이다 -
      // 어느 쪽이든 지금 할 일이 없다.
      res.status(409).json({ error: "already reviewed", code: "already_reviewed" });
      return;
    }
    throw e;
  }
  res.sendStatus(204);
});

/** 운영자가 거절한다. 사유는 파트너 화면에 그대로 보인다. */
router.post("/promotion-requests/:id/reject", siteAdminRequired, async (req, res) => {
  const note = String(req.body?.note ?? "").trim();
  if (note === "") {
    // 사유 없이 거절하면 업체는 무엇을 고쳐 다시 내야 할지 알 수 없다.
    res.status(400).json({ error: "note required", code: "note_required" });
    return;
  }
  // 승인과 같은 이유로 상태를 조건에 넣는다. 이미 승인된 건을 거절로
  // 덮으면 광고는 걸린 채 신청만 거절로 남는다.
  const done = await prisma.promotion_request.updateMany({
    where: { id: String(req.params.id), status: "pending" },
    data: {
      status: "rejected",
      review_note: note.slice(0, 500),
      reviewed_at: new Date(),
      updated_at: new Date(),
    },
  });
  if (done.count !== 1) {
    res.status(409).json({ error: "already reviewed", code: "already_reviewed" });
    return;
  }
  res.sendStatus(204);
});

/** 날짜별 집계를 읽어 합계와 일자별 줄을 만든다. 파트너 화면과 어드민이
 *  같은 숫자를 봐야 해서 한 군데서 만든다 - 따로 세면 반드시 어긋난다. */
async function promotionStats(
  facilities: { kind: string; key: string }[],
  fromDay: Date,
) {
  if (facilities.length === 0) return new Map<string, { impressions: number; clicks: number; days: { day: string; impressions: number; clicks: number }[] }>();
  const rows = await prisma.promotion_stat_daily.findMany({
    where: { OR: facilities.map((f) => ({ kind: f.kind, key: f.key })), day: { gte: fromDay } },
    orderBy: { day: "asc" },
  });
  const out = new Map<string, { impressions: number; clicks: number; days: { day: string; impressions: number; clicks: number }[] }>();
  for (const r of rows) {
    const k = r.kind + ":" + r.key;
    const cur = out.get(k) ?? { impressions: 0, clicks: 0, days: [] };
    cur.impressions += r.impressions;
    cur.clicks += r.clicks;
    cur.days.push({
      day: r.day.toISOString().slice(0, 10),
      impressions: r.impressions,
      clicks: r.clicks,
    });
    out.set(k, cur);
  }
  return out;
}

/** 지난 N 일의 시작(KST). 기본 30 일. */
function statsFrom(days: number): Date {
  const kst = new Date(Date.now() + 9 * 3600 * 1000);
  const start = new Date(
    Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate()),
  );
  start.setUTCDate(start.getUTCDate() - (days - 1));
  return start;
}

/**
 * GET /partner/promotions/mine — 내 광고와 그 성적.
 *
 * 파트너가 자기 숫자를 직접 보게 한다. 지금까지는 어드민만 볼 수 있어,
 * 광고비를 받고도 "얼마나 보였냐"에 사람이 손으로 답해야 했다.
 *
 * 계정과 시설을 잇는 것은 facility_promotion.account_id 하나다. 어드민이
 * 광고를 등록할 때 계정을 고르지 않았다면 여기서는 아무것도 안 보인다.
 */
router.get("/promotions/mine", partnerRequired, async (req, res) => {
  const days = Math.min(Math.max(Number(req.query.days ?? 30) || 30, 1), 180);

  // 계정에 달린 광고와, 계정에 묶인 가게의 광고를 함께 본다.
  //
  // 둘 다 봐야 하는 이유는 광고가 이 흐름보다 먼저 있었기 때문이다.
  // 운영자가 어드민에서 직접 등록한 줄에는 계정이 안 붙어 있을 수 있다.
  // 그것까지 못 보면, 가게를 묶어 줘도 파트너 화면은 여전히 비어 있다.
  const account = await prisma.hospital_account.findUnique({
    where: { id: req.partner!.sub },
    select: { facility_kind: true, facility_key: true },
  });
  const linked =
    account?.facility_kind != null && account.facility_key != null
      ? { kind: account.facility_kind, key: account.facility_key }
      : null;

  const mine = await prisma.facility_promotion.findMany({
    where: {
      OR: [
        { account_id: req.partner!.sub },
        ...(linked != null ? [linked] : []),
      ],
    },
    orderBy: [{ ends_at: "desc" }],
  });
  const stats = await promotionStats(mine, statsFrom(days));

  // 상호를 함께 낸다. 번호만 보여 주면 자기 가게인지도 알 수 없다.
  const [clinics, shops] = await Promise.all([
    prisma.eye_clinic.findMany({
      where: { ykiho: { in: mine.filter((p) => p.kind === "eye").map((p) => p.key) } },
      select: { ykiho: true, name: true, address: true },
    }),
    prisma.optical_shop.findMany({
      where: { license_no: { in: mine.filter((p) => p.kind === "optical").map((p) => p.key) } },
      select: { license_no: true, name: true, address: true },
    }),
  ]);
  const names = new Map<string, { name: string; address: string }>();
  for (const c of clinics) names.set("eye:" + c.ykiho, { name: c.name, address: c.address });
  for (const sh of shops) names.set("optical:" + sh.license_no, { name: sh.name, address: sh.address });

  const now = new Date();
  res.json(
    mine.map((p) => {
      const k = p.kind + ":" + p.key;
      const s = stats.get(k) ?? { impressions: 0, clicks: 0, days: [] };
      return {
        id: p.id,
        kind: p.kind,
        key: p.key,
        name: names.get(k)?.name ?? null,
        address: names.get(k)?.address ?? null,
        tier: p.tier,
        // 날짜만 준다. 화면이 ISO 를 잘라 쓰면 UTC 날짜가 나와 시작일이
        // 하루 전으로 보인다.
        startsAt: kstDateString(p.starts_at),
        endsAt: kstDateString(p.ends_at),
        live: p.starts_at <= now && p.ends_at >= now,
        impressions: s.impressions,
        clicks: s.clicks,
        days: s.days,
      };
    }),
  );
});

/**
 * 내 동에 광고 자리가 남았는지.
 *
 * 광고는 행정동 하나에 한 곳만 판다. 그래서 이 답은 가늠이 아니라 곧 살 수
 * 있는지이고, 실제로 막는 자리는 결제(payment.ts)다.
 */
router.get("/promotions/availability", partnerRequired, async (req, res) => {
  // 값도 함께 보낸다. 화면이 숫자를 들고 있으면 가격을 올린 날 결제창과
  // 안내가 어긋난다.
  const me = await linkedFacility(req.partner!.sub);
  if (me == null) {
    // 인증 전이어도 값은 보여 준다. 0 을 보내면 화면에 "0원"이 떠서 무료로
    // 읽힌다(파일럿 업체가 짚었다). 업종은 가입할 때 정해지니 값도 정해져
    // 있다. 결제는 그대로 막힌다 - accountMonthly 는 묶인 업체로만 셈한다.
    const acc = await prisma.hospital_account.findUnique({
      where: { id: req.partner!.sub },
      select: { business_kind: true },
    });
    const monthly = monthlyAmount(acc?.business_kind === "optical" ? "optical" : "eye");
    res.json({ monthly, regionName: null, nearby: 0, full: false, nextFreeOn: null });
    return;
  }
  const monthly = monthlyAmount(me.kind);

  let region: { code: string; name: string };
  let taken: { endsAt: Date }[];
  try {
    region = await regionOf(me.lat, me.lng);
    taken = await adsInRegion(me.kind, region.code, me.key);
  } catch (e) {
    if (e instanceof RegionUnknown) {
      // 동을 모르면 "자리 있음"이라고 말하지 않는다. 그 말을 믿고 결제로
      // 가면 거기서 막힌다.
      res.status(503).json({ error: "region unknown", code: "region_unknown" });
      return;
    }
    throw e;
  }

  const full = taken.length >= AD_SLOTS;
  res.json({
    monthly,
    regionName: region.name,
    nearby: taken.length,
    full,
    // 찼을 때, 가장 먼저 끝나는 광고가 끝나는 날. 그 뒤로 사면 자리가
    // 빈다 - 기다릴지 말지는 업체가 정한다.
    nextFreeOn: full ? kstDateString(taken[0].endsAt) : null,
  });
});

router.get("/promotions", siteAdminRequired, async (_req, res) => {
  const rows = await prisma.facility_promotion.findMany({
    // 결제순으로 본다. 끝나는 날 순으로 두면 방금 결제한 것이 기간에 따라
    // 목록 가운데에 섞여, 들어왔는지 확인하러 온 사람이 찾아 헤맨다.
    // 연장은 created_at 을 건드리지 않으니 처음 건 때가 기준이다.
    orderBy: [{ created_at: "desc" }],
    include: { account: { select: { id: true, hospital_name: true, email: true } } },
  });

  // 번호만 보여 주면 어느 업체인지 알 수 없다. 명부에서 상호와 주소를
  // 끌어와 함께 보인다 - 번호가 틀려 아무 데도 안 붙는 광고를 등록한
  // 경우도 여기서 드러난다(이름이 비어 나온다).
  const eyeKeys = rows.filter((r) => r.kind === "eye").map((r) => r.key);
  const opticalKeys = rows.filter((r) => r.kind === "optical").map((r) => r.key);
  const [clinics, shops] = await Promise.all([
    eyeKeys.length > 0
      ? prisma.eye_clinic.findMany({
          where: { ykiho: { in: eyeKeys } },
          select: { ykiho: true, name: true, address: true },
        })
      : Promise.resolve([]),
    opticalKeys.length > 0
      ? prisma.optical_shop.findMany({
          where: { license_no: { in: opticalKeys } },
          select: { license_no: true, name: true, address: true },
        })
      : Promise.resolve([]),
  ]);
  const facility = new Map<string, { name: string; address: string }>([
    ...clinics.map(
      (c) => [`eye:${c.ykiho}`, { name: c.name, address: c.address }] as const,
    ),
    ...shops.map(
      (sh) =>
        [`optical:${sh.license_no}`, { name: sh.name, address: sh.address }] as const,
    ),
  ]);

  // 지난 30일 성적을 같이 낸다. 어드민이 파트너와 같은 숫자를 봐야
  // 문의가 왔을 때 화면을 맞춰 놓고 이야기할 수 있다.
  const stats = await promotionStats(rows, statsFrom(30));

  const now = Date.now();
  res.json(
    rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      key: r.key,
      impressions30d: stats.get(`${r.kind}:${r.key}`)?.impressions ?? 0,
      clicks30d: stats.get(`${r.kind}:${r.key}`)?.clicks ?? 0,
      facilityName: facility.get(`${r.kind}:${r.key}`)?.name ?? null,
      facilityAddress: facility.get(`${r.kind}:${r.key}`)?.address ?? null,
      tier: r.tier,
      startsOn: kstDateString(r.starts_at),
      endsOn: kstDateString(r.ends_at),
      // 기간이 지났는지는 화면이 다시 재지 않아도 되게 서버가 답한다.
      active: r.starts_at.getTime() <= now && r.ends_at.getTime() >= now,
      accountId: r.account?.id ?? null,
      accountName: r.account?.hospital_name ?? null,
      accountEmail: r.account?.email ?? null,
      note: r.note,
    })),
  );
});

router.put("/promotions", siteAdminRequired, async (req, res) => {
  const parsed = promotionSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "invalid body", code: "validation_error" });
    return;
  }
  const b = parsed.data;
  // 끝나는 날 23:59:59 까지 살아 있게 한다. 날짜만 받아 그대로 쓰면 그날
  // 0시에 광고가 꺼져, 하루를 덜 받은 셈이 된다.
  const startsAt = new Date(`${b.startsOn}T00:00:00+09:00`);
  const endsAt = new Date(`${b.endsOn}T23:59:59+09:00`);
  if (endsAt.getTime() < startsAt.getTime()) {
    res.status(400).json({ error: "ends before starts", code: "validation_error" });
    return;
  }

  const row = await prisma.facility_promotion.upsert({
    where: { kind_key: { kind: b.kind, key: b.key } },
    create: {
      kind: b.kind,
      key: b.key,
      tier: b.tier,
      starts_at: startsAt,
      ends_at: endsAt,
      account_id: b.accountId ?? null,
      note: b.note ?? null,
    },
    update: {
      tier: b.tier,
      starts_at: startsAt,
      ends_at: endsAt,
      account_id: b.accountId ?? null,
      note: b.note ?? null,
      updated_at: new Date(),
    },
  });
  res.status(201).json({ id: row.id });
});

router.delete("/promotions/:id", siteAdminRequired, async (req, res) => {
  await prisma.facility_promotion
    .delete({ where: { id: String(req.params.id) } })
    .catch(() => null);
  res.sendStatus(200);
});

export default router;

/* ---- 소식 (clinic notices) --------------------------------------------- *
 * A clinic posts these itself: reopening dates, doctor changes, events. They
 * hang off the clinic's own profile, so every handler resolves the profile
 * from the logged-in partner rather than trusting an id from the request.
 * ----------------------------------------------------------------------- */

const noticeSchema = zod.object({
  title: zod.string().trim().min(1).max(120),
  body: zod.string().trim().min(1).max(5000),
  kind: zod.enum(["notice", "event"]).optional(),
  pinned: zod.boolean().optional(),
  published: zod.boolean().optional(),
});

/** The partner's own profile, or null when they haven't created one yet. */
async function ownProfile(partnerId: string) {
  return prisma.hospital_profile.findFirst({
    where: { owner_account_id: partnerId },
    select: { id: true },
  });
}

/** GET /partner/notices */
/* ---- 카카오 병원 검색 (프로필 등록 보조) ------------------------------- *
 * 프로필은 카카오 place id 로 묶인다. 병원 담당자에게 그 번호를 찾아
 * 입력하라고 하면 오타가 나고, 오타여도 저장은 성공해서 앱에 아무것도
 * 안 뜨는데 원인을 알 방법이 없다. 이름으로 찾아 고르게 하면 그 부류의
 * 문제가 통째로 사라지고 전화·주소도 함께 채워진다.
 * ----------------------------------------------------------------------- */
router.get("/place-search", partnerRequired, async (req, res) => {
  const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
  if (q.length < 2) {
    res.json({ places: [] });
    return;
  }
  res.json({ places: await findPlaces(q) });
});

router.get("/notices", partnerRequired, async (req, res) => {
  const profile = await ownProfile(req.partner!.sub);
  if (profile == null) {
    res.json({ notices: [] });
    return;
  }
  const rows = await prisma.hospital_notice.findMany({
    where: { profile_id: profile.id },
    orderBy: [{ pinned: "desc" }, { created_at: "desc" }],
  });
  res.json({
    notices: rows.map((n) => ({
      id: n.id,
      title: n.title,
      body: n.body,
      kind: n.kind,
      pinned: n.pinned,
      published: n.published,
      createdAt: n.created_at.toISOString(),
    })),
  });
});

/** POST /partner/notices */
router.post("/notices", partnerRequired, async (req, res) => {
  const parsed = noticeSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ message: validationMessage(parsed.error) });
    return;
  }
  const profile = await ownProfile(req.partner!.sub);
  if (profile == null) {
    res.status(409).json({ message: "프로필을 먼저 저장한 뒤 소식을 등록할 수 있습니다." });
    return;
  }
  const row = await prisma.hospital_notice.create({
    data: { ...parsed.data, profile_id: profile.id },
  });
  if (row.pinned) await unpinOthers(profile.id, row.id);
  res.status(201).json({ id: row.id });
});

/** PATCH /partner/notices/:id */
router.patch("/notices/:id", partnerRequired, async (req, res) => {
  const parsed = noticeSchema.partial().safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ message: validationMessage(parsed.error) });
    return;
  }
  const profile = await ownProfile(req.partner!.sub);
  if (profile == null) {
    res.sendStatus(404);
    return;
  }
  // Scoped by profile_id as well as id — otherwise a partner could edit
  // another clinic's notice by guessing its id.
  const result = await prisma.hospital_notice.updateMany({
    where: { id: String(req.params.id), profile_id: profile.id },
    data: { ...parsed.data, updated_at: new Date() },
  });
  if (result.count === 0) {
    res.sendStatus(404);
    return;
  }
  if (parsed.data.pinned) {
    await unpinOthers(profile.id, String(req.params.id));
  }
  res.json({ ok: true });
});

/** DELETE /partner/notices/:id */
router.delete("/notices/:id", partnerRequired, async (req, res) => {
  const profile = await ownProfile(req.partner!.sub);
  if (profile == null) {
    res.sendStatus(404);
    return;
  }
  const result = await prisma.hospital_notice.deleteMany({
    where: { id: String(req.params.id), profile_id: profile.id },
  });
  res.sendStatus(result.count === 0 ? 404 : 204);
});
