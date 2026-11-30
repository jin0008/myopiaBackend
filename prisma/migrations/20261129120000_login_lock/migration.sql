-- 로그인 5회 실패 잠금. 계정에 둔다 - IP 로만 세면 IP 를 바꿔 가며 한 계정을 계속 두드릴 수 있다.
ALTER TABLE "user" ADD COLUMN "login_failed_count" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "user" ADD COLUMN "login_locked_until" TIMESTAMPTZ(6);
ALTER TABLE "hospital_account" ADD COLUMN "login_failed_count" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "hospital_account" ADD COLUMN "login_locked_until" TIMESTAMPTZ(6);

-- 세션마다 무활동 만료 시간(분). 비면 24시간. 사이트 관리자 세션만 30분.
ALTER TABLE "session" ADD COLUMN "idle_minutes" INTEGER;
