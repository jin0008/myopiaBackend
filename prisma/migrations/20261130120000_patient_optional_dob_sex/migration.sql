-- 안경처방전으로 새로 등록하는 환자는 성별·생년월일 없이도 만든다(교수님 요청).
-- 보호자가 앱에서 처방전 QR 을 연결할 때나 의사가 차트에서 나중에 채운다.
ALTER TABLE "patient" ALTER COLUMN "sex" DROP NOT NULL;
ALTER TABLE "patient" ALTER COLUMN "encrypted_date_of_birth" DROP NOT NULL;
