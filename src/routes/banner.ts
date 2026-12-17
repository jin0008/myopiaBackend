import crypto from "crypto";
import fs from "fs";
import path from "path";
import express from "express";
import multer from "multer";
import zod from "zod";
import prisma from "../lib/prisma";
import { siteAdminRequired } from "../lib/middlewares";
import { validationMessage } from "../lib/validationError";

const router = express.Router();

// Banner images live on local disk (low volume — a handful of banners at a
// time — so no need for a separate GCS bucket). Persists across deploys since
// `uploads/` is gitignored, not part of the checked-out source tree.
const UPLOAD_DIR = path.join(__dirname, "../../uploads/banners");
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// Hardcoded like the other prod-domain references in this codebase
// (docs/nginx-security-headers.conf, myodoc's app.json `origin`) — there's no
// per-environment PUBLIC_ORIGIN config yet.
const PUBLIC_ORIGIN = "https://myopiamanage.org";

// 확장자는 파일 이름이 아니라 허용한 형식에서 정한다. 이름도 mimetype 도
// 보내는 쪽이 정하는 값이라, "x.svg"·"x.html" 을 image/png 로 올리면 우리
// 도메인에서 스크립트가 도는 문서가 된다 (communityUpload.ts 와 같은 이유).
const EXT_BY_TYPE: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (_req, file, cb) => cb(null, `${crypto.randomUUID()}${EXT_BY_TYPE[file.mimetype]}`),
  }),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
  fileFilter: (_req, file, cb) => cb(null, file.mimetype in EXT_BY_TYPE),
});

/**
 * 화면이 빈 칸을 "" 로 보낸다. 안 적은 것과 빈 글자는 같은 뜻이라 null 로
 * 바꿔 받는다 - 그대로 min(1) 에 걸리게 두면, 서브타이틀을 비웠다는
 * 이유로 배너가 저장되지 않는다.
 */
const optionalText = zod.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? null : v),
  zod.string().min(1).nullable().optional(),
);

const createSchema = zod.object({
  // 목록에서만 보이는 이름. 앱에 뜨는 title 과 따로 둔다.
  admin_name: zod.string().trim().min(1, "관리용 이름을 적어 주세요."),
  // 이미지에 글이 이미 들어간 배너가 있다. 비우면 "" 로 둔다 (칸이 NOT NULL).
  title: zod.string().trim().default(""),
  subtitle: optionalText,
  badge_text: optionalText,
  image_url: zod.string().url("이미지를 올리거나 이미지 주소를 적어 주세요."),
  link_url: zod.string().url("연결 링크 주소를 적어 주세요."),
  placement: zod.string().min(1).optional(),
  sort_order: zod.number().int().optional(),
  active: zod.boolean().optional(),
  is_ad: zod.boolean().optional(),
  // 비우면(null) 앱이 그림 비율을 보고 고른다. 화면은 "자동"을 "" 로 보낸다.
  layout: zod.preprocess(
    (v) => (v === "" ? null : v),
    zod.enum(["wide", "compact"]).nullable().optional(),
  ),
  // 날짜도 비우면 "" 로 온다.
  start_at: zod.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? null : v),
    zod.string().datetime().nullable().optional(),
  ),
  end_at: zod.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? null : v),
    zod.string().datetime().nullable().optional(),
  ),
});
const patchSchema = createSchema.partial();

// POST /banner/upload — admin, multipart/form-data field "image".
// Returns { url } for use as image_url in create/update.
router.post("/upload", siteAdminRequired, upload.single("image"), (req, res) => {
  if (!req.file) {
    res.status(400).json({ message: "no image file (or not an image)" });
    return;
  }
  res.status(201).json({
    url: `${PUBLIC_ORIGIN}/api/banner/uploads/${req.file.filename}`,
  });
});

// GET /banner/uploads/:filename — public, serves uploaded banner images.
router.get("/uploads/:filename", (req, res) => {
  const filePath = path.join(UPLOAD_DIR, path.basename(req.params.filename));
  res.sendFile(filePath, (err) => {
    if (err) res.sendStatus(404);
  });
});

// GET /banner — admin list (includes inactive/expired).
router.get("/", siteAdminRequired, async (_req, res) => {
  const rows = await prisma.ad_banner.findMany({
    orderBy: [{ placement: "asc" }, { sort_order: "asc" }],
  });

  // 지난 30일 성적을 함께 낸다. 광고를 팔면 "몇 번 보였나"를 줘야 하는데,
  // 숫자를 보려고 다른 화면을 열게 하면 아무도 안 본다.
  const from = new Date();
  from.setUTCDate(from.getUTCDate() - 30);
  const stats = await prisma.banner_stat_daily.groupBy({
    by: ["banner_id"],
    where: { banner_id: { in: rows.map((r) => r.id) }, day: { gte: from } },
    _sum: { impressions: true, clicks: true },
  });
  const byId = new Map(stats.map((s) => [s.banner_id, s._sum]));
  res.json(
    rows.map((r) => ({
      ...r,
      impressions30d: byId.get(r.id)?.impressions ?? 0,
      clicks30d: byId.get(r.id)?.clicks ?? 0,
    })),
  );
});

// GET /banner/:id — single (for the edit form).
router.get("/:id", siteAdminRequired, async (req, res) => {
  const row = await prisma.ad_banner.findUnique({
    where: { id: String(req.params.id) },
  });
  if (row == null) {
    res.sendStatus(404);
    return;
  }
  res.json(row);
});

// POST /banner — create.
router.post("/", siteAdminRequired, async (req, res) => {
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ message: validationMessage(parsed.error) });
    return;
  }
  const d = parsed.data;
  const row = await prisma.ad_banner.create({
    data: {
      admin_name: d.admin_name,
      title: d.title,
      subtitle: d.subtitle,
      badge_text: d.badge_text,
      image_url: d.image_url,
      link_url: d.link_url,
      placement: d.placement ?? "home",
      sort_order: d.sort_order ?? 0,
      active: d.active ?? true,
      is_ad: d.is_ad ?? false,
      layout: d.layout ?? null,
      start_at: d.start_at ? new Date(d.start_at) : null,
      end_at: d.end_at ? new Date(d.end_at) : null,
      created_by: req.authSession!.user_id,
    },
  });
  res.status(201).json(row);
});

// PATCH /banner/:id — edit.
router.patch("/:id", siteAdminRequired, async (req, res) => {
  const parsed = patchSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ message: validationMessage(parsed.error) });
    return;
  }
  const { start_at, end_at, ...rest } = parsed.data;
  const row = await prisma.ad_banner
    .update({
      where: { id: String(req.params.id) },
      data: {
        ...rest,
        ...(start_at !== undefined && { start_at: start_at ? new Date(start_at) : null }),
        ...(end_at !== undefined && { end_at: end_at ? new Date(end_at) : null }),
        updated_at: new Date(),
      },
    })
    .catch(() => null);
  if (row == null) {
    res.sendStatus(404);
    return;
  }
  res.json(row);
});

// DELETE /banner/:id — remove.
router.delete("/:id", siteAdminRequired, async (req, res) => {
  await prisma.ad_banner
    .delete({ where: { id: String(req.params.id) } })
    .catch(() => {});
  res.sendStatus(204);
});

export default router;
