import crypto from "node:crypto";
import prisma from "./prisma";

export const PATIENT_REGISTRATION_NUMBER_SALT =
  "d7d2f58f79e41d20a8a13f8a70a520586f58fa30bc083f753f4468768614d9c4"; //don't change this salt

export function hashRegistrationNumber(registrationNumber: string): string {
  return crypto
    .createHmac("sha256", PATIENT_REGISTRATION_NUMBER_SALT)
    .update(registrationNumber, "utf8")
    .digest("hex");
}

export function verifyRegistrationNumber(
  registrationNumber: string,
  hash: string,
): boolean {
  return hashRegistrationNumber(registrationNumber) === hash;
}

/**
 * 보호자가 넣은 등록번호로 그 병원 환자를 찾는다.
 *
 * 병원 차트는 번호를 0 으로 채워 보여 주는데(00012345) 저장은 0 없이(12345)
 * 된 경우가 있다. 해시라 저장된 쪽을 고칠 수 없으니 찾을 때 0 을 뗀 번호로 한
 * 번 더 본다. 그대로 맞는 기록이 먼저다 - 둘 다 있으면 넣은 그대로를 고른다.
 */
export async function findPatientByRegistrationNumber(hospitalId: string, input: string) {
  const exact = input.trim();
  const stripped = exact.replace(/^0+(?=.)/, "");
  for (const r of stripped === exact ? [exact] : [exact, stripped]) {
    const patient = await prisma.patient.findUnique({
      where: {
        registration_number_hash_hospital_id: {
          registration_number_hash: hashRegistrationNumber(r),
          hospital_id: hospitalId,
        },
      },
    });
    if (patient != null) return patient;
  }
  return null;
}
