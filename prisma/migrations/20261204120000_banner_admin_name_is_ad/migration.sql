-- 목록에서 구분할 관리용 이름. 앱에 보이는 title 은 비울 수 있게 되어
-- 목록이 "(제목 없음)" 투성이가 됐다. 기존 배너는 title 을 그대로 옮긴다.
ALTER TABLE "ad_banner" ADD COLUMN "admin_name" TEXT NOT NULL DEFAULT '';
UPDATE "ad_banner" SET "admin_name" = "title";

-- 광고로 표시하면 앱 배너 우측 상단에 AD 배지가 붙는다.
ALTER TABLE "ad_banner" ADD COLUMN "is_ad" BOOLEAN NOT NULL DEFAULT false;
