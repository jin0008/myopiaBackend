-- 커뮤니티 글 사이 배너의 모양. NULL 이면 앱이 그림 비율을 보고 고른다
-- (가로로 길면 전체 배너, 아니면 작은 카드). "wide" | "compact" 는 운영자가 정한 것.
ALTER TABLE "ad_banner" ADD COLUMN "layout" TEXT;
