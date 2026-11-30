# 계정 간 교차 조회(IDOR) 자가 점검

IDX 내부관리규정 ⑨-8. 2026-11-29 기준 `src/routes/*.ts` 의 모든 경로(329개).

## 방법
1. `python3 scripts/idor-scan.py out.json` 이 경로마다 인증 미들웨어와 소유권 확인 흔적(병원 소속 환자 `isPatientInHospital`, 내 병원 `req.healthcare_professional.hospital_id`, 내 자녀 `findOwnedChild`·`guardChild`, 작성자 `user_id !== userId`, 파트너 계정 등)을 찾는다.
2. 주소·본문·쿼리로 ID 를 받는데 흔적이 없는 경로, 그리고 흔적이 '내 계정'처럼 넓기만 한 수정·삭제 경로는 손으로 읽었다.

## 결과 요약
- 고칠 곳 **없음**. 남의 기록을 ID 만 바꿔 열거나 고칠 수 있는 경로는 찾지 못했다.
- 수동 확인한 것: 커뮤니티 글·댓글·투표·후기 수정/삭제(모두 작성자 확인 후 403/404), 웹 보호자 연결 해제(`user_id` 로 범위 제한), 공개 업로드 4곳, 초대 토큰 2곳, 결제 웹훅(본문을 믿지 않고 결제사에 다시 조회).
- 로그인 없는 경로 61개는 모두 로그인·가입·비밀번호 재설정 흐름, 공개 자료(칼럼·배너·병원 찾기·정적 목록), 결제사 콜백이다.
- 진료 기록 경로(환자·측정·굴절·치료·K값·처방)는 2026-10-20 점검과 같이 병원 소속 확인이 걸려 있다.

## 다시 점검할 때
새 경로를 만들면 이 스크립트를 돌려 `⚠️` 가 생기는지 본다. 도우미 함수 이름이 새로 생기면 스크립트의 `OWN` 목록에 넣는다.

## 전체 표
| 파일 | 메서드 | 경로 | 인증 | 소유권·범위 확인 | 판정 |
|---|---|---|---|---|---|
| adInquiry.ts | POST | `/` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| adInquiry.ts | GET | `/` | 사이트관리자 | 사이트 관리자 | ✅ |
| adInquiry.ts | PATCH | `/:id` | 사이트관리자 | 사이트 관리자 | ✅ |
| alert_recipient.ts | GET | `/` | 병원관리자 | 내 병원 | ✅ |
| alert_recipient.ts | POST | `/` | 병원관리자 | 내 병원 | ✅ |
| alert_recipient.ts | DELETE | `/:id` | 병원관리자 | 내 병원 | ✅ |
| alert_setting.ts | GET | `/` | 로그인 | ID 인자 없음(본인 범위) | ✅ |
| alert_setting.ts | PUT | `/` | 사이트관리자 | 사이트 관리자 | ✅ |
| appDownload.ts | GET | `/` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| appStats.ts | GET | `/` | 사이트관리자 | 보호자-자녀 연결, 사이트 관리자 | ✅ |
| appStats.ts | GET | `/guardians` | 사이트관리자 | 보호자-자녀 연결, 사이트 관리자 | ✅ |
| appStats.ts | POST | `/guardians/:id/suspend` | 사이트관리자 | 사이트 관리자 | ✅ |
| appStats.ts | POST | `/guardians/:id/unsuspend` | 사이트관리자 | 사이트 관리자 | ✅ |
| appStats.ts | DELETE | `/guardians/:id` | 사이트관리자 | 사이트 관리자 | ✅ |
| audit_log.ts | GET | `/` | 사이트관리자 | 사이트 관리자 | ✅ |
| audit_log.ts | GET | `/export` | 사이트관리자 | 사이트 관리자 | ✅ |
| audit_log.ts | POST | `/download` | 로그인 | 내 계정, 병원 소속 환자, 사이트 관리자 | ✅ |
| audit_log.ts | GET | `/patient/:patientId` | 승인 의료인 | 내 병원, 병원 소속 환자 | ✅ |
| auth.ts | POST | `/passwordLogin` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| auth.ts | POST | `/googleLogin` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| auth.ts | POST | `/login/password` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| auth.ts | POST | `/2fa/setup` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| auth.ts | POST | `/2fa/setup/confirm` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| auth.ts | POST | `/2fa/verify` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| auth.ts | POST | `/admin/users/:userId/2fa/reset` | 사이트관리자 | 내 계정, 사이트 관리자 | ✅ |
| auth.ts | POST | `/password/send-code` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| auth.ts | POST | `/password/verify-code` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| auth.ts | POST | `/password/reset` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| auth.ts | GET | `/logout` | 로그인 | ID 인자 없음(본인 범위) | ✅ |
| auth.ts | GET | `/user` | 로그인 | 내 계정, 사이트 관리자 | ✅ |
| auth.ts | POST | `/consent` | 로그인 | 내 계정 | ✅ |
| auth.ts | PATCH | `/user` | 로그인 | 내 계정 | ✅ |
| auth.ts | POST | `/user/passwordAuth` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| auth.ts | POST | `/passwordAuth` | 로그인 | 내 계정 | ✅ |
| auth.ts | PATCH | `/user/passwordAuth` | 로그인 | ID 인자 없음(본인 범위) | ✅ |
| auth.ts | POST | `/user/googleAuth` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| auth.ts | POST | `/googleAuth` | 로그인 | 내 계정 | ✅ |
| auth.ts | DELETE | `/googleAuth` | 로그인 | 내 계정 | ✅ |
| auth.ts | DELETE | `/passwordAuth` | 로그인 | 내 계정 | ✅ |
| auth.ts | DELETE | `/user` | 로그인 | 내 계정 | ✅ |
| banner.ts | POST | `/upload` | 사이트관리자 | 사이트 관리자 | ✅ |
| banner.ts | GET | `/uploads/:filename` | 없음 | 공개 이미지(배너) | ✅ |
| banner.ts | GET | `/` | 사이트관리자 | 사이트 관리자 | ✅ |
| banner.ts | GET | `/:id` | 사이트관리자 | 사이트 관리자 | ✅ |
| banner.ts | POST | `/` | 사이트관리자 | 내 계정, 사이트 관리자 | ✅ |
| banner.ts | PATCH | `/:id` | 사이트관리자 | 사이트 관리자 | ✅ |
| banner.ts | DELETE | `/:id` | 사이트관리자 | 사이트 관리자 | ✅ |
| column.ts | POST | `/upload` | 사이트관리자 | 사이트 관리자 | ✅ |
| column.ts | GET | `/uploads/:filename` | 없음 | 공개 이미지(칼럼) | ✅ |
| column.ts | GET | `/` | 사이트관리자 | 사이트 관리자 | ✅ |
| column.ts | GET | `/:id` | 사이트관리자 | 사이트 관리자 | ✅ |
| column.ts | POST | `/` | 사이트관리자 | 내 계정, 사이트 관리자 | ✅ |
| column.ts | PATCH | `/:id` | 사이트관리자 | 사이트 관리자 | ✅ |
| column.ts | DELETE | `/:id` | 사이트관리자 | 사이트 관리자 | ✅ |
| communityUpload.ts | POST | `/community/uploads` | 앱 로그인 | ID 인자 없음(본인 범위) | ✅ |
| communityUpload.ts | GET | `/community/uploads/:filename` | 없음 | 살아 있는 글에 붙은 사진만, 파일명 UUID | ✅ |
| growth_data.ts | GET | `/ethnicity_list` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| growth_data.ts | GET | `/` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| healthcare_professional.ts | POST | `/` | 로그인 | 내 계정 | ✅ |
| healthcare_professional.ts | PATCH | `/` | 승인 의료인 | 내 계정 | ✅ |
| healthcare_professional.ts | PATCH | `/hospital` | 승인 의료인 | 내 계정 | ✅ |
| healthcare_professional.ts | PATCH | `/:healthcare_professional_id` | 사이트관리자 | 사이트 관리자 | ✅ |
| healthcare_professional.ts | DELETE | `/:healthcare_professional_id` | 로그인, 사이트관리자 | 사이트 관리자 | ✅ |
| hospital.ts | GET | `/` | 없음 | 사이트 관리자 | ✅ |
| hospital.ts | PATCH | `/name_ko` | 병원관리자 | 내 병원, 병원 관리자 | ✅ |
| hospital.ts | PATCH | `/:hospital_id/name_ko` | 사이트관리자 | 사이트 관리자 | ✅ |
| hospital.ts | GET | `/:hostpital_id/healthcare_professional` | 사이트관리자 | 사이트 관리자 | ✅ |
| hospital.ts | GET | `/:hospital_id/measurement` | 사이트관리자 | 사이트 관리자 | ✅ |
| hospital.ts | GET | `/healthcare_professional` | 병원관리자 | 내 병원, 병원 관리자 | ✅ |
| hospital.ts | DELETE | `/healthcare_professional/:id` | 병원관리자 | 내 병원, 병원 관리자 | ✅ |
| hospital.ts | PATCH | `/healthcare_professional/:id` | 병원관리자 | 내 병원, 병원 관리자 | ✅ |
| hospital_profile.ts | POST | `/upload-many` | 사이트관리자 | 사이트 관리자 | ✅ |
| hospital_profile.ts | POST | `/upload` | 사이트관리자 | 사이트 관리자 | ✅ |
| hospital_profile.ts | GET | `/uploads/:filename` | 없음 | 공개 이미지(병원 소개) | ✅ |
| hospital_profile.ts | GET | `/moderation/:kakaoPlaceId/reviews` | 사이트관리자 | 사이트 관리자 | ✅ |
| hospital_profile.ts | PATCH | `/moderation/reviews/:id` | 사이트관리자 | 사이트 관리자 | ✅ |
| hospital_profile.ts | GET | `/place-search` | 사이트관리자 | 사이트 관리자 | ✅ |
| hospital_profile.ts | GET | `/mine` | 병원관리자 | 내 병원, 병원 관리자 | ✅ |
| hospital_profile.ts | PUT | `/mine` | 병원관리자 | 내 병원, 병원 관리자 | ✅ |
| hospital_profile.ts | GET | `/mine/notices` | 병원관리자 | 내 병원, 병원 관리자 | ✅ |
| hospital_profile.ts | POST | `/mine/notices` | 병원관리자 | 내 병원, 병원 관리자 | ✅ |
| hospital_profile.ts | PATCH | `/mine/notices/:noticeId` | 병원관리자 | 내 병원, 병원 관리자 | ✅ |
| hospital_profile.ts | DELETE | `/mine/notices/:noticeId` | 병원관리자 | 내 병원, 병원 관리자 | ✅ |
| hospital_profile.ts | GET | `/mine/place-search` | 병원관리자 | 병원 관리자 | ✅ |
| hospital_profile.ts | POST | `/mine/upload-many` | 병원관리자 | 병원 관리자 | ✅ |
| hospital_profile.ts | POST | `/mine/upload` | 병원관리자 | 병원 관리자 | ✅ |
| hospital_profile.ts | GET | `/` | 사이트관리자 | 사이트 관리자 | ✅ |
| hospital_profile.ts | PATCH | `/notices/:noticeId` | 사이트관리자 | 사이트 관리자 | ✅ |
| hospital_profile.ts | DELETE | `/notices/:noticeId` | 사이트관리자 | 사이트 관리자 | ✅ |
| hospital_profile.ts | GET | `/:id` | 사이트관리자 | 사이트 관리자 | ✅ |
| hospital_profile.ts | POST | `/` | 사이트관리자 | 내 계정, 사이트 관리자 | ✅ |
| hospital_profile.ts | PATCH | `/:id` | 사이트관리자 | 사이트 관리자 | ✅ |
| hospital_profile.ts | DELETE | `/:id` | 사이트관리자 | 사이트 관리자 | ✅ |
| hospital_profile.ts | GET | `/:id/notices` | 사이트관리자 | 사이트 관리자 | ✅ |
| hospital_profile.ts | POST | `/:id/notices` | 사이트관리자 | 사이트 관리자 | ✅ |
| measurement.ts | POST | `/` | 승인 의료인 | 내 계정, 내 병원, 병원 소속 환자 | ✅ |
| measurement.ts | PATCH | `/:measurementId` | 승인 의료인 | 내 병원 | ✅ |
| measurement.ts | DELETE | `/:measurementId` | 승인 의료인 | 내 병원 | ✅ |
| mobile.ts | GET | `/auth/nickname-available` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| mobile.ts | GET | `/auth/username-available` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| mobile.ts | POST | `/auth/email/send-code` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| mobile.ts | POST | `/auth/phone/send-code` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| mobile.ts | POST | `/auth/phone/verify-code` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| mobile.ts | POST | `/auth/email/verify-code` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| mobile.ts | POST | `/auth/signup` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| mobile.ts | POST | `/auth/login` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| mobile.ts | POST | `/auth/password/send-code` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| mobile.ts | POST | `/auth/password/verify-code` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| mobile.ts | POST | `/auth/password/reset` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| mobile.ts | POST | `/auth/social` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| mobile.ts | POST | `/auth/refresh` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| mobile.ts | PATCH | `/auth/me/nickname` | 앱 로그인 | 앱 사용자 | ✅ |
| mobile.ts | PATCH | `/auth/me/profile` | 앱 로그인 | 앱 사용자 | ✅ |
| mobile.ts | POST | `/auth/logout` | 앱 로그인 | 앱 사용자 | ✅ |
| mobile.ts | GET | `/auth/me` | 앱 로그인 | 앱 사용자 | ✅ |
| mobile.ts | POST | `/auth/consent` | 앱 로그인 | 앱 사용자 | ✅ |
| mobile.ts | DELETE | `/auth/me` | 앱 로그인 | 앱 사용자 | ✅ |
| mobile.ts | GET | `/children` | 앱 로그인 | 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | POST | `/children` | 앱 로그인 | 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | GET | `/me/self` | 앱 로그인 | 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | PUT | `/me/self` | 앱 로그인 | 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | PATCH | `/children/:childId` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | DELETE | `/children/:childId` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | GET | `/children/:childId/records` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | POST | `/children/:childId/records` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | PUT | `/children/:childId/records/:recordId` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | DELETE | `/children/:childId/records/:recordId` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | POST | `/children/:childId/prescriptions/ocr` | 앱 로그인 | 내 자녀, 앱 사용자 | ✅ |
| mobile.ts | GET | `/children/:childId/prescriptions` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | POST | `/children/:childId/prescriptions` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | PUT | `/children/:childId/prescriptions/:prescriptionId` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | DELETE | `/children/:childId/prescriptions/:prescriptionId` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | GET | `/treatment-options` | 앱 로그인 | 공개 목록(인자는 필터) | ✅ |
| mobile.ts | GET | `/children/:childId/treatment-records` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | POST | `/children/:childId/treatment-records` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | PUT | `/children/:childId/treatment-records/:treatmentRecordId` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | DELETE | `/children/:childId/treatment-records/:treatmentRecordId` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | GET | `/children/:childId/growth-records` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | POST | `/children/:childId/growth-records` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | PUT | `/children/:childId/growth-records/:growthRecordId` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | DELETE | `/children/:childId/growth-records/:growthRecordId` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | GET | `/children/:childId/progress` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | GET | `/children/:childId/care` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | PUT | `/children/:childId/care` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | GET | `/children/:childId/reminders` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | POST | `/children/:childId/reminders` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | PATCH | `/children/:childId/reminders/:id` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | DELETE | `/children/:childId/reminders/:id` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | GET | `/hospitals` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| mobile.ts | GET | `/hospitals/search` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| mobile.ts | POST | `/children/:childId/hospital-links` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | GET | `/link-invites/:token` | 앱 로그인 | 추측 불가 토큰(일회용, 14일), 병원명만 반환 | ✅ |
| mobile.ts | POST | `/link-invites/:token/verify` | 앱 로그인 | 토큰 + 생년월일 확인, 5회 틀리면 폐기 | ✅ |
| mobile.ts | POST | `/children/:childId/hospital-links/by-invite` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | DELETE | `/children/:childId/hospital-links/:hospitalId` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | GET | `/children/:childId/axial-length` | 앱 로그인 | 내 자녀, 보호자-자녀 연결 | ✅ |
| mobile.ts | GET | `/children/:childId/refractive-error` | 앱 로그인 | 내 자녀, 보호자-자녀 연결 | ✅ |
| mobile.ts | GET | `/children/:childId/mean-k` | 앱 로그인 | 내 자녀 | ✅ |
| mobile.ts | GET | `/children/:childId/treatments` | 앱 로그인 | 내 자녀 | ✅ |
| mobile.ts | GET | `/children/:childId/hospital-prescriptions` | 앱 로그인 | 내 자녀 | ✅ |
| mobile.ts | GET | `/children/:childId/summary` | 앱 로그인 | 내 자녀, 보호자-자녀 연결 | ✅ |
| mobile.ts | GET | `/children/:childId/parental-myopia` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | PUT | `/children/:childId/parental-myopia` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | GET | `/children/:childId/${urlSegment}` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | POST | `/children/:childId/${urlSegment}` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | DELETE | `/children/:childId/${urlSegment}/:entryId` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | GET | `/children/:childId/lifestyle-reminder` | 앱 로그인 | 내 자녀, 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | GET | `/community/posts` | 앱(선택) | 앱 사용자 | ✅ |
| mobile.ts | GET | `/community/expert-hospitals` | 없음 | 파트너 계정 | ✅ |
| mobile.ts | POST | `/community/posts` | 앱 로그인 | 앱 사용자 | ✅ |
| mobile.ts | GET | `/community/posts/popular` | 앱(선택) | 앱 사용자 | ✅ |
| mobile.ts | GET | `/community/posts/:id` | 앱(선택) | 앱 사용자 | ✅ |
| mobile.ts | PATCH | `/community/posts/:id` | 앱 로그인 | 앱 사용자 | ✅ |
| mobile.ts | DELETE | `/community/posts/:id` | 앱 로그인 | 앱 사용자 | ✅ |
| mobile.ts | GET | `/community/posts/:id/comments` | 앱(선택) | 앱 사용자, 파트너 계정 | ✅ |
| mobile.ts | POST | `/community/posts/:id/comments` | 앱 로그인 | 앱 사용자 | ✅ |
| mobile.ts | PATCH | `/community/comments/:id` | 앱 로그인 | 앱 사용자 | ✅ |
| mobile.ts | DELETE | `/community/comments/:id` | 앱 로그인 | 앱 사용자 | ✅ |
| mobile.ts | POST | `/community/posts/:id/like` | 앱 로그인 | 앱 사용자 | ✅ |
| mobile.ts | DELETE | `/community/posts/:id/like` | 앱 로그인 | 앱 사용자 | ✅ |
| mobile.ts | POST | `/community/comments/:id/like` | 앱 로그인 | 앱 사용자 | ✅ |
| mobile.ts | DELETE | `/community/comments/:id/like` | 앱 로그인 | 앱 사용자 | ✅ |
| mobile.ts | POST | `/chat` | 앱(선택) | 사이트 관리자, 앱 사용자 | ✅ |
| mobile.ts | GET | `/banners` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| mobile.ts | GET | `/columns` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| mobile.ts | GET | `/columns/:id` | 없음 | 공개 칼럼 | ✅ |
| mobile.ts | POST | `/banner-events` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| mobile.ts | POST | `/facilities/promotion-events` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| mobile.ts | GET | `/facilities/by-id` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| mobile.ts | GET | `/facilities/by-name` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| mobile.ts | GET | `/facilities` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| mobile.ts | GET | `/treatment/hospitals` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| mobile.ts | GET | `/facilities/search` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| mobile.ts | GET | `/hospital-profiles/summary` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| mobile.ts | GET | `/hospital-profile/:kakaoPlaceId` | 앱(선택) | 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | GET | `/hospital-profile/:kakaoPlaceId/reviews` | 앱(선택) | 보호자-자녀 연결, 앱 사용자 | ✅ |
| mobile.ts | POST | `/hospital-profile/:kakaoPlaceId/reviews` | 앱 로그인 | 앱 사용자 | ✅ |
| mobile.ts | DELETE | `/hospital-profile/:kakaoPlaceId/reviews/:id` | 앱 로그인 | 앱 사용자 | ✅ |
| mobile.ts | GET | `/treatments` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| moderation.ts | POST | `/reports` | 앱 로그인 | 앱 사용자 | ✅ |
| moderation.ts | GET | `/blocks` | 앱 로그인 | 앱 사용자 | ✅ |
| moderation.ts | POST | `/blocks/:userId` | 앱 로그인 | 앱 사용자 | ✅ |
| moderation.ts | DELETE | `/blocks/:userId` | 앱 로그인 | 사이트 관리자, 앱 사용자 | ✅ |
| news.ts | GET | `/` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| notification.ts | GET | `/notifications` | 앱 로그인 | 앱 사용자 | ✅ |
| notification.ts | GET | `/notifications/unread-count` | 앱 로그인 | 앱 사용자 | ✅ |
| notification.ts | POST | `/notifications/read` | 앱 로그인 | 앱 사용자 | ✅ |
| notification.ts | PUT | `/notifications/push-token` | 앱 로그인 | 앱 사용자 | ✅ |
| notification.ts | DELETE | `/notifications/push-token` | 앱 로그인 | 앱 사용자 | ✅ |
| notification.ts | GET | `/notifications/prefs` | 앱 로그인 | 앱 사용자 | ✅ |
| notification.ts | PUT | `/notifications/prefs` | 앱 로그인 | 앱 사용자 | ✅ |
| partner.ts | POST | `/signup` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| partner.ts | POST | `/password/send-code` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| partner.ts | POST | `/password/verify-code` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| partner.ts | POST | `/password/reset` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| partner.ts | POST | `/login` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| partner.ts | GET | `/me` | 파트너 | 파트너 계정 | ✅ |
| partner.ts | POST | `/profile/upload` | 파트너 | ID 인자 없음(본인 범위) | ✅ |
| partner.ts | POST | `/profile/upload-many` | 파트너 | ID 인자 없음(본인 범위) | ✅ |
| partner.ts | GET | `/profile` | 파트너 | 파트너 계정 | ✅ |
| partner.ts | PUT | `/profile` | 파트너 | 파트너 계정 | ✅ |
| partner.ts | GET | `/accounts` | 사이트관리자 | 사이트 관리자 | ✅ |
| partner.ts | PATCH | `/accounts/:id` | 사이트관리자 | 사이트 관리자 | ✅ |
| partner.ts | POST | `/accounts/:id/claim-profile` | 사이트관리자 | 사이트 관리자 | ✅ |
| partner.ts | PUT | `/accounts/:id/facility` | 사이트관리자 | 사이트 관리자 | ✅ |
| partner.ts | PATCH | `/accounts/:id/brands` | 사이트관리자 | 사이트 관리자 | ✅ |
| partner.ts | DELETE | `/accounts/:id` | 사이트관리자 | 사이트 관리자 | ✅ |
| partner.ts | GET | `/unclaimed-profiles` | 사이트관리자 | 사이트 관리자 | ✅ |
| partner.ts | GET | `/facilities` | 사이트관리자 | 사이트 관리자 | ✅ |
| partner.ts | GET | `/my-facilities` | 파트너 | 파트너 계정 | ✅ |
| partner.ts | GET | `/verification` | 파트너 | 파트너 계정 | ✅ |
| partner.ts | POST | `/verification` | 파트너 | 파트너 계정 | ✅ |
| partner.ts | GET | `/verifications` | 사이트관리자 | 사이트 관리자 | ✅ |
| partner.ts | GET | `/verifications/:id/docs/:name` | 사이트관리자 | 사이트 관리자 | ✅ |
| partner.ts | POST | `/verifications/:id/review` | 사이트관리자 | 내 계정, 사이트 관리자 | ✅ |
| partner.ts | POST | `/inquiry` | 파트너 | 파트너 계정 | ✅ |
| partner.ts | POST | `/promotion-requests` | 파트너 | 파트너 계정 | ✅ |
| partner.ts | GET | `/promotion-requests/mine` | 파트너 | 파트너 계정 | ✅ |
| partner.ts | DELETE | `/promotion-requests/:id` | 파트너 | 파트너 계정 | ✅ |
| partner.ts | GET | `/promotion-requests` | 사이트관리자 | 사이트 관리자 | ✅ |
| partner.ts | POST | `/promotion-requests/:id/approve` | 사이트관리자 | 사이트 관리자 | ✅ |
| partner.ts | POST | `/promotion-requests/:id/reject` | 사이트관리자 | 사이트 관리자 | ✅ |
| partner.ts | GET | `/promotions/mine` | 파트너 | 파트너 계정 | ✅ |
| partner.ts | GET | `/promotions/availability` | 파트너 | 파트너 계정 | ✅ |
| partner.ts | GET | `/promotions` | 사이트관리자 | 사이트 관리자 | ✅ |
| partner.ts | PUT | `/promotions` | 사이트관리자 | 사이트 관리자 | ✅ |
| partner.ts | DELETE | `/promotions/:id` | 사이트관리자 | 사이트 관리자, 파트너 계정 | ✅ |
| partner.ts | GET | `/place-search` | 파트너 | ID 인자 없음(본인 범위) | ✅ |
| partner.ts | GET | `/notices` | 파트너 | 파트너 계정 | ✅ |
| partner.ts | POST | `/notices` | 파트너 | 파트너 계정 | ✅ |
| partner.ts | PATCH | `/notices/:id` | 파트너 | 파트너 계정 | ✅ |
| partner.ts | DELETE | `/notices/:id` | 파트너 | 파트너 계정 | ✅ |
| partnerQuestions.ts | GET | `/` | 파트너 | 파트너 계정 | ✅ |
| partnerQuestions.ts | GET | `/:id` | 파트너 | 파트너 계정 | ✅ |
| partnerQuestions.ts | PUT | `/:id/answer` | 파트너 | 파트너 계정 | ✅ |
| partnerQuestions.ts | DELETE | `/:id/answer` | 파트너 | 파트너 계정 | ✅ |
| patient.ts | GET | `/` | 승인 의료인 | 내 병원 | ✅ |
| patient.ts | GET | `/deleteRequest` | 병원관리자 | 내 병원, 병원 관리자 | ✅ |
| patient.ts | POST | `/deleteRequest` | 승인 의료인 | 내 병원, 병원 소속 환자 | ✅ |
| patient.ts | POST | `/deleteRequest/:id/approve` | 병원관리자 | 내 병원, 병원 관리자, 병원 소속 환자 | ✅ |
| patient.ts | POST | `/deleteRequest/:id/reject` | 병원관리자 | 내 병원, 병원 관리자, 병원 소속 환자 | ✅ |
| patient.ts | GET | `/:patientId/data` | 승인 의료인 | 내 병원, 병원 소속 환자 | ✅ |
| patient.ts | GET | `/:patientId/data/latest` | 승인 의료인 | 내 병원, 병원 소속 환자 | ✅ |
| patient.ts | POST | `/:patientId/data` | 승인 의료인 | 내 병원, 병원 소속 환자 | ✅ |
| patient.ts | GET | `/:patientId` | 로그인 | 내 계정, 보호자-자녀 연결 | ✅ |
| patient.ts | POST | `/` | 승인 의료인 | 내 계정, 내 병원 | ✅ |
| patient.ts | PATCH | `/:patientId` | 승인 의료인 | 내 병원, 병원 소속 환자 | ✅ |
| patient.ts | DELETE | `/:patientId` | 병원관리자 | 내 병원, 병원 관리자 | ✅ |
| patient.ts | GET | `/:patientId/app-links` | 승인 의료인 | 내 병원, 병원 소속 환자, 보호자-자녀 연결 | ✅ |
| patient.ts | DELETE | `/:patientId/app-links/:linkId` | 병원관리자 | 내 병원, 병원 관리자, 병원 소속 환자, 보호자-자녀 연결 | ✅ |
| patient.ts | POST | `/:patientId/link-invite` | 승인 의료인 | 내 병원, 병원 소속 환자 | ✅ |
| patientPrescription.ts | POST | `/lookup` | 승인 의료인, 처방 시범 | 내 병원 | ✅ |
| patientPrescription.ts | POST | `/` | 승인 의료인, 처방 시범 | 내 계정 | ✅ |
| patientPrescription.ts | GET | `/` | 승인 의료인, 처방 시범 | 내 병원 | ✅ |
| patientPrescription.ts | GET | `/settings` | 승인 의료인, 처방 시범 | 내 병원 | ✅ |
| patientPrescription.ts | PUT | `/settings` | 병원관리자, 처방 시범 | 내 병원, 병원 관리자 | ✅ |
| patientPrescription.ts | GET | `/:id` | 승인 의료인, 처방 시범 | 내 병원 | ✅ |
| patient_k.ts | PUT | `/` | 승인 의료인 | 내 병원, 병원 소속 환자 | ✅ |
| patient_treatment.ts | POST | `/` | 승인 의료인 | 내 병원, 병원 소속 환자 | ✅ |
| patient_treatment.ts | PATCH | `/:id` | 승인 의료인 | 내 병원 | ✅ |
| patient_treatment.ts | DELETE | `/:id` | 승인 의료인 | 내 병원 | ✅ |
| payment.ts | POST | `/checkout` | 파트너 | 파트너 계정 | ✅ |
| payment.ts | POST | `/nice/return` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| payment.ts | POST | `/nice/webhook` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| payment.ts | GET | `/me` | 파트너 | 파트너 계정 | ✅ |
| payment.ts | POST | `/billing` | 파트너 | 파트너 계정 | ✅ |
| payment.ts | POST | `/billing/cancel` | 파트너 | 파트너 계정 | ✅ |
| payment.ts | GET | `/` | 사이트관리자 | 사이트 관리자 | ✅ |
| payment.ts | POST | `/:id/cancel` | 사이트관리자 | 사이트 관리자 | ✅ |
| payment.ts | POST | `/sync` | 사이트관리자 | 사이트 관리자 | ✅ |
| poll.ts | GET | `/polls` | 앱(선택) | 앱 사용자 | ✅ |
| poll.ts | POST | `/polls` | 앱 로그인 | 앱 사용자 | ✅ |
| poll.ts | GET | `/polls/popular` | 앱(선택) | 앱 사용자 | ✅ |
| poll.ts | GET | `/polls/:id` | 앱(선택) | 앱 사용자 | ✅ |
| poll.ts | POST | `/polls/:id/vote` | 앱 로그인 | 앱 사용자 | ✅ |
| poll.ts | DELETE | `/polls/:id` | 앱 로그인 | 앱 사용자 | ✅ |
| poll.ts | GET | `/polls/:id/comments` | 앱(선택) | 앱 사용자 | ✅ |
| poll.ts | POST | `/polls/:id/comments` | 앱 로그인 | 앱 사용자 | ✅ |
| poll.ts | PATCH | `/polls/comments/:id` | 앱 로그인 | 앱 사용자 | ✅ |
| poll.ts | DELETE | `/polls/comments/:id` | 앱 로그인 | 앱 사용자 | ✅ |
| poll.ts | POST | `/polls/comments/:id/like` | 앱 로그인 | 앱 사용자 | ✅ |
| poll.ts | DELETE | `/polls/comments/:id/like` | 앱 로그인 | 앱 사용자 | ✅ |
| refractive_error.ts | POST | `/` | 승인 의료인 | 내 계정, 내 병원, 병원 소속 환자 | ✅ |
| refractive_error.ts | PATCH | `/:refractiveErrorId` | 승인 의료인 | 내 병원 | ✅ |
| refractive_error.ts | DELETE | `/:id` | 승인 의료인 | 내 병원 | ✅ |
| search.ts | GET | `/search` | 앱(선택) | 앱 사용자 | ✅ |
| security_setting.ts | GET | `/` | 사이트관리자 | 사이트 관리자 | ✅ |
| security_setting.ts | PUT | `/` | 사이트관리자 | 내 계정, 사이트 관리자 | ✅ |
| static.ts | GET | `/country` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| static.ts | GET | `/instrument` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| static.ts | GET | `/ethnicity` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| static.ts | GET | `/treatment` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| static.ts | GET | `/refractive_error_method` | 없음 | 공개 경로(로그인·공개 자료) | ✅ |
| study.ts | GET | `/admin` | 사이트관리자 | 사이트 관리자 | ✅ |
| study.ts | POST | `/admin` | 사이트관리자 | 사이트 관리자 | ✅ |
| study.ts | PATCH | `/admin/:studyId` | 사이트관리자 | 사이트 관리자 | ✅ |
| study.ts | DELETE | `/admin/:studyId` | 사이트관리자 | 사이트 관리자 | ✅ |
| study.ts | GET | `/admin/:studyId/hospital` | 사이트관리자 | 사이트 관리자 | ✅ |
| study.ts | PUT | `/admin/:studyId/hospital` | 사이트관리자 | 사이트 관리자 | ✅ |
| study.ts | GET | `/available` | 승인 의료인 | 내 병원 | ✅ |
| study.ts | GET | `/enrollment` | 승인 의료인 | 내 병원, 병원 소속 환자 | ✅ |
| study.ts | POST | `/enrollment` | 승인 의료인 | 내 계정, 내 병원, 병원 소속 환자 | ✅ |
| study.ts | GET | `/enrollment/:enrollmentId` | 승인 의료인 | 내 병원 | ✅ |
| study.ts | POST | `/enrollment/:enrollmentId/visit` | 승인 의료인 | 내 계정, 내 병원 | ✅ |
| study.ts | PATCH | `/enrollment/:enrollmentId/visit/:visitId` | 승인 의료인 | 내 계정, 내 병원 | ✅ |
| study.ts | DELETE | `/enrollment/:enrollmentId/visit/:visitId` | 승인 의료인 | 내 병원 | ✅ |
| user.ts | GET | `/patient` | 로그인 | 내 계정 | ✅ |
| user.ts | POST | `/patient` | 로그인 | 내 계정 | ✅ |
| user.ts | DELETE | `/patient/:patientId` | 로그인 | 내 계정 | ✅ |
