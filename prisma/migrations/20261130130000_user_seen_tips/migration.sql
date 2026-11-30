-- 새 기능 안내(팝업·화살표)를 계정마다 한 번만 띄우려고 본 것을 적어 둔다.
ALTER TABLE "user" ADD COLUMN "seen_tips" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
