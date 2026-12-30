import "dotenv/config";

import express, { ErrorRequestHandler } from "express";
import bodyParser from "body-parser";
import cookieParser from "cookie-parser";
import cors from "cors";
import helmet from "helmet";

import adInquiryRoutes from "./routes/adInquiry";
import contactInquiryRoutes from "./routes/contactInquiry";
import appStatsRoutes from "./routes/appStats";
import authRoutes from "./routes/auth";
import healthcareProfessionalRoutes from "./routes/healthcare_professional";
import measurementRoutes from "./routes/measurement";
import refractiveErrorRoutes from "./routes/refractive_error";
import patientRoutes from "./routes/patient";
import patientPrescriptionRoutes from "./routes/patientPrescription";
import userRoutes from "./routes/user";
import hospitalRoutes from "./routes/hospital";
import patientTreatmentRoutes from "./routes/patient_treatment";
import staticRoutes from "./routes/static";
import growthDataRoutes from "./routes/growth_data";
import patientKRoutes from "./routes/patient_k";
import newsRoutes from "./routes/news";
import auditLogRoutes from "./routes/audit_log";
import alertRecipientRoutes from "./routes/alert_recipient";
import studyRoutes from "./routes/study";
import alertSettingRoutes from "./routes/alert_setting";
import securitySettingRoutes from "./routes/security_setting";
import mobileRoutes from "./routes/mobile";
import pollRoutes from "./routes/poll";
import communityUploadRoutes from "./routes/communityUpload";
import moderationRoutes, { moderationAdminRouter } from "./routes/moderation";
import notificationRoutes from "./routes/notification";
import searchRoutes from "./routes/search";
import columnRoutes from "./routes/column";
import bannerRoutes from "./routes/banner";
import paymentRoutes from "./routes/payment";
import hospitalProfileRoutes from "./routes/hospital_profile";
import partnerRoutes from "./routes/partner";
import partnerQuestionRoutes from "./routes/partnerQuestions";
import appDownloadRoutes from "./routes/appDownload";
import { runPushReminders } from "./jobs/pushReminders";

import { authLimiter, inquiryLimiter, lookupLimiter, smsLimiter } from "./lib/security";
import { bulkViewWatch } from "./lib/adminGuard";

import { PrismaClientKnownRequestError } from "@prisma/client/runtime/library";
import { Prisma } from "@prisma/client";
import { decryptSymmetric, encryptSymmetric } from "./services/encrpytion";

const app = express();

// Behind the nginx reverse proxy: trust the first proxy hop so req.ip is the
// real client IP (from X-Forwarded-For). Required for per-client rate limiting.
app.set("trust proxy", 1);

declare global {
  namespace Express {
    interface Request {
      authSession?: Prisma.sessionGetPayload<{}>;
      healthcare_professional?: Prisma.healthcare_professionalGetPayload<{}>;
    }
  }
}

app.use(cookieParser());
// 처방전 양식 설정에는 로고·도장 이미지(data URL)가 들어 있어 기본 한도(100kb)를 넘는다.
// nginx 기본 한도(1m)와 맞춘다.
// 전역 파서보다 먼저 이 경로만 넓혀 둔다 - 먼저 읽힌 본문은 전역 파서가 건너뛴다.
app.use("/patient/prescriptions/settings", bodyParser.json({ limit: "1mb" }));
app.use(bodyParser.json());
app.use(cors());
app.use(
  helmet({
    // The API is consumed cross-origin (mobile app + myopiamanage.org web),
    // so relax CORP.
    crossOriginResourcePolicy: { policy: "cross-origin" },

    // nginx already adds these four headers to every response, including
    // /api (see docs/nginx-security-headers.conf). Leaving them enabled here
    // sent each one twice and produced two conflicting Referrer-Policy values
    // (helmet "no-referrer" vs nginx "strict-origin-when-cross-origin").
    // nginx is the single source of truth for them. Every other helmet header
    // (COOP, Origin-Agent-Cluster, X-Download-Options, hidePoweredBy, ...)
    // stays at its secure default.
    strictTransportSecurity: false,
    xFrameOptions: false,
    xContentTypeOptions: false,
    referrerPolicy: false,
  }),
);

// Brute-force protection on authentication endpoints (see lib/security.ts).
// Mounted before the routers so they run first for these specific paths.
app.use("/auth/passwordLogin", authLimiter);
app.use("/auth/googleLogin", authLimiter);
// 로그인 2단계(6자리)·비밀번호 찾기. 코드는 대입할 수 있는 크기라 막아야 한다.
app.use("/auth/login", authLimiter);
app.use("/auth/2fa", authLimiter);
app.use("/auth/password", authLimiter);
app.use("/api/mobile/auth/login", authLimiter);
// 인증번호는 남의 주소로도 보낼 수 있다. 제한이 없으면 이 엔드포인트가
// 메일 폭탄 도구가 되고, 발신 도메인 평판이 깎여 정상 메일까지 스팸함으로 간다.
app.use("/api/mobile/auth/email", authLimiter);
app.use("/api/mobile/auth/phone", authLimiter);
app.post("/api/mobile/auth/phone/send-code", smsLimiter);
// 아이디 사용 가능 확인은 성공해도 정보를 내주므로 성공까지 세는 제한을 쓴다.
app.use("/api/mobile/auth/username-available", lookupLimiter);
// 병원 등록번호는 대개 연속된 숫자라 순서대로 대입할 수 있다. 맞히면 남의
// 아이 진료 기록에 붙으므로, 성공까지 세는 제한을 건다. 초대 링크가 주
// 경로가 됐지만 이 길도 남아 있다.
app.use("/api/mobile/children/:childId/hospital-links", lookupLimiter);
// 초대 토큰은 대입할 수 있는 크기가 아니지만, 두드리는 것 자체를 막는다.
app.use("/api/mobile/link-invites", lookupLimiter);
// nginx 가 /api 접두사를 떼고 넘긴다(/api/mobile 만 예외). 다른 관리
// 라우트들과 같이 루트에 둬야 브라우저의 /api/ad-inquiry 가 여기 닿는다.
app.post("/ad-inquiry", inquiryLimiter);
app.post("/api/mobile/inquiry", inquiryLimiter);
// 가입한 파트너의 광고 문의도 같은 한도. 로그인했어도 계정 하나로 메일을 쏟을 수 있다.
app.post("/partner/inquiry", inquiryLimiter);
app.use("/partner/login", authLimiter);
// 인증번호 발송은 남의 주소로도 호출할 수 있어 제한이 필요하다.
app.use("/partner/password", authLimiter);
app.use("/partner/signup", authLimiter);

app.use("/auth", authRoutes);
app.use("/healthcare_professional", healthcareProfessionalRoutes);
app.use("/measurement", measurementRoutes);
app.use("/refractive_error", refractiveErrorRoutes);
app.use("/patient_k", patientKRoutes);
// /patient 보다 먼저 - 거기의 GET /:patientId 가 "prescriptions" 를 잡는다.
app.use("/patient/prescriptions", patientPrescriptionRoutes);
app.use("/patient", bulkViewWatch, patientRoutes);
app.use("/user", userRoutes);
app.use("/hospital", hospitalRoutes);
app.use("/patient_treatment", patientTreatmentRoutes);
app.use("/growth_data", growthDataRoutes);
app.use("/static", staticRoutes);
app.use("/news", newsRoutes);
app.use("/audit_log", auditLogRoutes);
app.use("/alert_recipient", alertRecipientRoutes);
app.use("/study", studyRoutes);
app.use("/alert_setting", alertSettingRoutes);
app.use("/security_setting", securitySettingRoutes);
app.use("/column", columnRoutes);
app.use("/banner", bannerRoutes);
app.use("/hospital-profile", hospitalProfileRoutes);
app.use("/partner/questions", partnerQuestionRoutes);
app.use("/partner", partnerRoutes);
app.use("/payment", paymentRoutes);
app.use("/ad-inquiry", adInquiryRoutes);
app.use("/app-stats", appStatsRoutes);
app.use("/app", appDownloadRoutes);
app.use("/moderation", moderationAdminRouter);
app.use("/api/mobile", moderationRoutes);
app.use("/api/mobile", notificationRoutes);
app.use("/api/mobile", searchRoutes);
app.use("/api/mobile", pollRoutes);
app.use("/api/mobile", communityUploadRoutes);
app.use("/api/mobile", contactInquiryRoutes);
app.use("/api/mobile", mobileRoutes);

const prismaErrorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (err instanceof PrismaClientKnownRequestError) {
    if (["P2002", "P2004", "P2006", "P2007"].includes(err.code)) {
      console.log(err.message);
      res.sendStatus(400);
      return;
    }
  }
  next(err);
};

const globalErrorHandler: ErrorRequestHandler = (err, req, res, next) => {
  console.error(err);
  res.sendStatus(500);
};

app.use(prismaErrorHandler);
app.use(globalErrorHandler);

// 운영에서는 같은 서버의 nginx 만 부른다(proxy_pass http://127.0.0.1:3000).
// 모든 주소에서 받으면 GCP 방화벽 한 겹만 남아, 규칙이 실수로 열리면 nginx 를
// 건너 바로 닿는다. 로컬 개발은 vite 가 localhost 로 부르는데 그게 ::1 로 풀리기도
// 해서 제한하지 않는다.
const host = process.env.NODE_ENV === "production" ? "127.0.0.1" : "::";
app.listen(3000, host, () => console.log(`Listening on ${host}:3000`));

/**
 * 정해진 시각에 보내는 알림(치료 체크·일정).
 *
 * 크론 대신 서버 안에서 돈다. 프로세스가 하나뿐이라 겹칠 일이 없고,
 * 별도 크론을 두면 배포할 때 그쪽도 함께 챙겨야 한다. 그래도 겹쳐 돌 때를
 * 대비해 보낸 자국(push_sent)으로 한 번 더 막는다.
 *
 * 매시 정각에 맞춰 첫 실행을 미룬다. 서버를 3시 50분에 재시작하면 그때부터
 * 한 시간마다가 되어, 매시 50분에 도는 크론이 된다.
 */
{
  const HOUR = 3600 * 1000;
  const untilNextHour = HOUR - (Date.now() % HOUR);
  setTimeout(() => {
    void runPushReminders();
    setInterval(() => void runPushReminders(), HOUR);
  }, untilNextHour);
}
