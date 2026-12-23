import express from "express";
import prisma from "../lib/prisma";
import { hospitalDisplayName } from "../lib/hospitalName";
import zod from "zod";
import {
  approvedProfessionalRequired,
  hospitalAdminRequired,
  loginRequired,
  validateRequestBody,
} from "../lib/middlewares";
import { audit_action, myopia_status, sex } from "@prisma/client";
import { PrismaClientKnownRequestError } from "@prisma/client/runtime/library";
import { decryptSymmetric, encryptSymmetric, decryptOptional } from "../services/encrpytion";
import { isPatientInHospital } from "../lib/authorization";
import bcrypt from "bcrypt";
import { hashRegistrationNumber } from "../lib/hash";
import { auditContextFromRequest, writeAuditLog } from "../services/audit";
import { createLinkInvite, sendInviteEmail } from "../services/linkInvite";
import { notify } from "../lib/notify";

const router = express.Router();

router.get("/", approvedProfessionalRequired, async (req, res) => {
  const orderBy = req.query.orderBy as string;
  const allowedOrderBys = [
    "created_at",
    "registration_number",
    "date_of_birth",
    "sex",
  ];
  if (!allowedOrderBys.includes(orderBy)) {
    res.sendStatus(400);
    return;
  }

  const orderByDirection =
    req.query.orderByDirection === "asc" ? "asc" : "desc";
  const data = await prisma.hospital
    .findUnique({
      where: {
        id: req.healthcare_professional!.hospital_id,
      },
      include: {
        patient: {
          include: {
            // 목록에서 연동 여부를 바로 보이게 한다. 없으면 어느 환자가
            // 보호자 앱과 이어져 있는지 카드를 하나씩 열어 봐야 알 수
            // 있고, 삭제가 왜 막히는지도 열어 보기 전에는 모른다.
            _count: { select: { child_hospital_link: true } },
          },
        },
      },
    })
    .then((data) => data?.patient ?? [])
    .then(async (patients) => {
      return Promise.all(
        patients.map(async ({ _count, ...patient }) => ({
          ...patient,
          date_of_birth: await decryptOptional(patient.encrypted_date_of_birth),
          registration_number: await decryptSymmetric(
            patient.encrypted_registration_number,
          ),
          memo: patient.encrypted_memo
            ? await decryptSymmetric(patient.encrypted_memo)
            : null,
          appLinkCount: _count.child_hospital_link,
        })),
      );
    })
    .then((data) => {
      const multiplier = orderByDirection === "asc" ? 1 : -1;
      let comparatorFunction: (
        a: (typeof data)[number],
        b: (typeof data)[number],
      ) => number;
      switch (orderBy) {
        case "created_at":
          comparatorFunction = (a, b) =>
            multiplier * (a.created_at.getTime() - b.created_at.getTime());
          break;
        case "registration_number":
          comparatorFunction = (a, b) =>
            multiplier *
            a.registration_number.localeCompare(b.registration_number);
          break;
        case "date_of_birth":
          comparatorFunction = (a, b) =>
            multiplier * (a.date_of_birth ?? "").localeCompare(b.date_of_birth ?? "");
          break;
        case "sex":
          comparatorFunction = (a, b) =>
            multiplier * (a.sex ?? "").localeCompare(b.sex ?? "");
          break;
        default:
          throw new Error("this should not happen");
      }
      return data.sort(comparatorFunction);
    });

  // High-risk read: bulk patient list with decrypted PII (reg. number, DOB).
  writeAuditLog({
    ...auditContextFromRequest(req),
    tableName: "patient",
    action: "READ",
    hospitalId: req.healthcare_professional!.hospital_id,
    newValue: { scope: "patient_list", count: data.length },
  }).catch(console.error);

  res.json(data);
});

router.get("/deleteRequest", hospitalAdminRequired, async (req, res) => {
  const data = await prisma.pending_patient_deletion.findMany({
    where: {
      patient: {
        hospital_id: req.healthcare_professional!.hospital_id,
      },
    },
    include: {
      patient: true,
      healthcare_professional: true,
    },
  });
  res.json(data);
});

const deleteRequestSchema = zod.object({
  patient_id: zod.string().uuid(),
});
router.post(
  "/deleteRequest",
  validateRequestBody(deleteRequestSchema),
  approvedProfessionalRequired,
  async (req, res) => {
    const data = req.body as zod.infer<typeof deleteRequestSchema>;
    const authorized = await isPatientInHospital(
      data.patient_id,
      req.healthcare_professional!.hospital_id,
    );
    if (!authorized) {
      res.sendStatus(403);
      return;
    }

    await prisma.pending_patient_deletion.upsert({
      where: {
        patient_id: data.patient_id,
      },
      update: {
        requested_by: req.healthcare_professional!.user_id,
      },
      create: {
        patient_id: data.patient_id,
        requested_by: req.healthcare_professional!.user_id,
      },
    });
    res.sendStatus(200);
  },
);

router.post(
  "/deleteRequest/:id/approve",
  hospitalAdminRequired,
  async (req, res) => {
    const patientId = String(req.params.id);
    const authorized = await isPatientInHospital(
      patientId,
      req.healthcare_professional!.hospital_id,
    );

    if (!authorized) {
      res.sendStatus(403);
      return;
    }

    // 연동이 걸려 있으면 환자 삭제가 외래키에 막힌다. 트랜잭션이 통째로
    // 되돌아가 삭제 요청까지 남으므로, 무엇을 먼저 해야 하는지 알린다.
    const linked = await prisma.child_hospital_link.count({
      where: { patient_id: patientId },
    });
    if (linked > 0) {
      res.status(409).json({
        error: "patient is linked to a guardian app",
        code: "app_linked",
      });
      return;
    }

    const [, deleted] = await prisma.$transaction([
      prisma.pending_patient_deletion.delete({
        where: {
          patient_id: patientId,
        },
      }),
      prisma.patient.delete({
        where: {
          id: patientId,
        },
      }),
    ]);

    writeAuditLog({
      ...auditContextFromRequest(req),
      tableName: "patient",
      recordId: deleted.id,
      action: "DELETE",
      hospitalId: deleted.hospital_id,
      patientId: deleted.id,
      oldValue: {
        sex: deleted.sex,
        ethnicity_id: deleted.ethnicity_id,
        created_at: deleted.created_at,
      },
    }).catch(console.error);

    res.sendStatus(200);
  },
);

router.post(
  "/deleteRequest/:id/reject",
  hospitalAdminRequired,
  async (req, res) => {
    const patientId = String(req.params.id);
    const authorized = await isPatientInHospital(
      patientId,
      req.healthcare_professional!.hospital_id,
    );
    if (!authorized) {
      res.sendStatus(403);
      return;
    }
    await prisma.pending_patient_deletion.delete({
      where: {
        patient_id: patientId,
      },
    });
    res.sendStatus(200);
  },
);

router.get(
  "/:patientId/data",
  approvedProfessionalRequired,

  async (req, res) => {
    const patientId = String(req.params.patientId);

    const authorized = await isPatientInHospital(
      patientId,
      req.healthcare_professional!.hospital_id,
    );
    if (!authorized) {
      res.sendStatus(403);
      return;
    }

    const [
      nearwork_activity,
      outdoor_activity,
      mother_myopia_status,
      father_myopia_status,
    ] = await Promise.all([
      prisma.patient_nearwork_activity.findMany({
        where: { patient_id: patientId },
      }),
      prisma.patient_outdoor_activity.findMany({
        where: { patient_id: patientId },
      }),
      prisma.patient_parental_myopia_status.findMany({
        where: {
          patient_id: patientId,
          parent_sex: sex.female,
        },
      }),
      prisma.patient_parental_myopia_status.findMany({
        where: {
          patient_id: patientId,
          parent_sex: sex.male,
        },
      }),
    ]);

    res.json({
      nearwork_activity,
      outdoor_activity,
      mother_myopia_status,
      father_myopia_status,
    });
  },
);

router.get(
  "/:patientId/data/latest",
  approvedProfessionalRequired,
  async (req, res) => {
    const patientId = String(req.params.patientId);
    const authorized = await isPatientInHospital(
      patientId,
      req.healthcare_professional!.hospital_id,
    );
    if (!authorized) {
      res.sendStatus(403);
      return;
    }

    const [
      nearwork_activity,
      outdoor_activity,
      mother_myopia_status,
      father_myopia_status,
    ] = await Promise.all([
      prisma.patient_nearwork_activity.findFirst({
        where: { patient_id: patientId },
        orderBy: { timestamp: "desc" },
      }),
      prisma.patient_outdoor_activity.findFirst({
        where: { patient_id: patientId },
        orderBy: { timestamp: "desc" },
      }),
      prisma.patient_parental_myopia_status.findFirst({
        where: {
          patient_id: patientId,
          parent_sex: sex.female,
        },
        orderBy: { timestamp: "desc" },
      }),
      prisma.patient_parental_myopia_status.findFirst({
        where: {
          patient_id: patientId,
          parent_sex: sex.male,
        },
        orderBy: { timestamp: "desc" },
      }),
    ]);
    res.json({
      nearwork_activity,
      outdoor_activity,
      mother_myopia_status,
      father_myopia_status,
    });
  },
);

const postPatientDataSchema = zod
  .object({
    nearwork_activity: zod.object({
      hours: zod.number(),
    }),
    outdoor_activity: zod.object({
      hours: zod.number(),
    }),
    // 도수는 보호자가 앱에서 적는 값이다. 진료에서 상태만 고칠 때 함께
    // 돌려보내지 않으면, 새 행에 도수가 비어 그 값이 화면에서 사라진다.
    mother_myopia_status: zod.object({
      status: zod.nativeEnum(myopia_status),
      sph_od: zod.number().min(-20).max(20).nullish(),
      sph_os: zod.number().min(-20).max(20).nullish(),
    }),
    father_myopia_status: zod.object({
      status: zod.nativeEnum(myopia_status),
      sph_od: zod.number().min(-20).max(20).nullish(),
      sph_os: zod.number().min(-20).max(20).nullish(),
    }),
  })
  .partial();

router.post(
  "/:patientId/data",
  validateRequestBody(postPatientDataSchema),
  approvedProfessionalRequired,
  async (req, res) => {
    const patientId = String(req.params.patientId);
    const authorized = await isPatientInHospital(
      patientId,
      req.healthcare_professional!.hospital_id,
    );
    if (!authorized) {
      res.sendStatus(403);
      return;
    }
    const data = req.body as zod.infer<typeof postPatientDataSchema>;

    const transactions = [];
    if (data.nearwork_activity) {
      transactions.push(
        prisma.patient_nearwork_activity.create({
          data: {
            patient_id: patientId,
            hours: data.nearwork_activity.hours,
            source: "clinic",
          },
        }),
      );
    }
    if (data.outdoor_activity) {
      transactions.push(
        prisma.patient_outdoor_activity.create({
          data: {
            patient_id: patientId,
            hours: data.outdoor_activity.hours,
            source: "clinic",
          },
        }),
      );
    }
    if (data.mother_myopia_status) {
      transactions.push(
        prisma.patient_parental_myopia_status.create({
          data: {
            patient_id: patientId,
            parent_sex: sex.female,
            status: data.mother_myopia_status.status,
            sph_od: data.mother_myopia_status.sph_od ?? null,
            sph_os: data.mother_myopia_status.sph_os ?? null,
          },
        }),
      );
    }
    if (data.father_myopia_status) {
      transactions.push(
        prisma.patient_parental_myopia_status.create({
          data: {
            patient_id: patientId,
            parent_sex: sex.male,
            status: data.father_myopia_status.status,
            sph_od: data.father_myopia_status.sph_od ?? null,
            sph_os: data.father_myopia_status.sph_os ?? null,
          },
        }),
      );
    }

    await prisma.$transaction(transactions);
    res.sendStatus(200);
  },
);

router.get("/:patientId", loginRequired, async (req, res) => {
  await prisma.patient
    .findFirst({
      where: {
        id: String(req.params.patientId),
        OR: [
          {
            hospital: {
              // 승인된 의료진만. 병원을 골라 가입 신청만 해 둔 사람도 그
              // 병원 소속으로 잡혀, 이 조건이 없으면 승인 전에 등록번호·
              // 생년월일까지 풀린 차트를 열 수 있다.
              healthcare_professional: {
                some: {
                  approved: true,
                  user: {
                    id: req.authSession!.user_id,
                  },
                },
              },
            },
          },
          {
            user_patient: {
              some: {
                user: {
                  id: req.authSession!.user_id,
                },
              },
            },
          },
        ],
      },
      include: {
        hospital: true,
        ethnicity: true,
        measurement: true,
        patient_treatment: true,
        patient_k: true,
        refractive_error: true,
      },
    })
    .then(async (data) => {
      if (data == null) {
        res.sendStatus(404);
        return;
      }

      // 보호자가 앱에 옮겨 적은 검사값.
      //
      // 병원이 잰 값(measurement)과 한 배열로 합치지 않는다. 안축장은
      // 병원이 재는 값이고 이쪽은 부모가 듣고 옮겨 적은 값이라, 섞이면
      // 어느 것이 측정이고 어느 것이 기억인지 구분할 수 없다. 그 숫자로
      // 근시 진행을 판단하는 자리다.
      //
      // 그래도 보여는 준다. myopiamanage 를 쓰지 않는 다른 병원에서 받은
      // 검사는 보호자가 옮겨 적는 것이 유일한 통로인데, 안 보이면 그
      // 환자가 다른 곳에도 다녔다는 사실 자체가 차트에서 사라진다.
      // 구분해 두고 걸러 볼 수 있게 하는 편이, 숨기는 것보다 낫다.
      const parentRecords = await prisma.child_record.findMany({
        where: {
          parent_child_link: {
            child_hospital_link: { some: { patient_id: data.id, status: "active" } },
          },
          OR: [
            { axial_od: { not: null } },
            { axial_os: { not: null } },
            { sph_od: { not: null } },
            { sph_os: { not: null } },
          ],
        },
        orderBy: { recorded_on: "asc" },
        select: {
          id: true,
          recorded_on: true,
          axial_od: true,
          axial_os: true,
          sph_od: true,
          sph_os: true,
          cyl_od: true,
          cyl_os: true,
          memo: true,
        },
      });

      // 보호자가 앱에 적은 안경 처방전과 안경 종류. 병원에서 낸 처방이
      // 아니어도, 어떤 안경(마이오스마트·스텔리스트 등)을 썼는지는 진행을
      // 읽는 데 필요하다. 의사가 고치지 않는 값이라 그대로 넘긴다.
      const parentPrescriptions = await prisma.child_prescription.findMany({
        where: {
          parent_child_link: {
            child_hospital_link: { some: { patient_id: data.id, status: "active" } },
          },
        },
        orderBy: { prescribed_on: "desc" },
        select: {
          id: true,
          prescribed_on: true,
          sph_od: true,
          sph_os: true,
          cyl_od: true,
          cyl_os: true,
          axis_od: true,
          axis_os: true,
          lens_type: true,
          memo: true,
        },
      });

      // 보호자가 앱에 적은 치료. 병원 치료(patient_treatment)와 같은 목록을
      // 쓰지만 배열은 나눈다 - 다른 병원에서 받은 치료일 수 있고, 섞으면
      // 의사가 직접 넣은 것과 구분되지 않는다.
      const parentTreatments = await prisma.child_treatment.findMany({
        where: {
          parent_child_link: {
            child_hospital_link: { some: { patient_id: data.id, status: "active" } },
          },
        },
        orderBy: { start_date: "asc" },
        select: { id: true, treatment_id: true, start_date: true, end_date: true },
      });

      // High-risk read: full patient record with decrypted PII (reg. number,
      // DOB) plus all clinical measurements.
      writeAuditLog({
        ...auditContextFromRequest(req),
        tableName: "patient",
        recordId: data.id,
        action: "READ",
        hospitalId: data.hospital_id,
        patientId: data.id,
      }).catch(console.error);

      // 메모는 병원 내부용이다. 이 경로는 웹에서 아이와 연결된 보호자도
      // 부르므로, 그 병원의 승인된 의료진에게만 내준다.
      const isHospitalStaff =
        (await prisma.healthcare_professional.findFirst({
          where: {
            user_id: req.authSession!.user_id,
            hospital_id: data.hospital_id,
            approved: true,
          },
          select: { user_id: true },
        })) != null;
      const { encrypted_memo, ...rest } = data;

      res.json({
        ...rest,
        // measurement 와 같은 모양으로 낸다. 화면이 한 그래프에 두 종류를
        // 얹을 때 형태가 다르면 그 자리에서 변환하게 되고, 변환하는 곳이
        // 늘어나면 어긋난다.
        parent_record: parentRecords
          .filter((r) => r.axial_od != null || r.axial_os != null)
          .map((r) => ({
            id: r.id,
            date: r.recorded_on,
            od: r.axial_od,
            os: r.axial_os,
            memo: r.memo,
          })),
        // 도수도 같은 이유로 보여 준다. 다른 병원에서 받은 처방은 보호자가
        // 옮겨 적는 것이 유일한 통로다. refractive_error 와 같은 모양으로
        // 내되(method_id 는 없다 - 부모는 어떤 검사였는지 모른다) 배열을
        // 나눠 둔다. 섞으면 화면에서 다시 갈라야 한다.
        parent_refractive_error: parentRecords
          .filter((r) => r.sph_od != null || r.sph_os != null)
          .map((r) => ({
            id: r.id,
            date: r.recorded_on,
            od_sph: r.sph_od,
            os_sph: r.sph_os,
            od_cyl: r.cyl_od,
            os_cyl: r.cyl_os,
            memo: r.memo,
          })),
        parent_prescription: parentPrescriptions,
        parent_treatment: parentTreatments,
        date_of_birth: await decryptOptional(data.encrypted_date_of_birth),
        registration_number: await decryptSymmetric(
          data.encrypted_registration_number,
        ),
        memo:
          isHospitalStaff && encrypted_memo
            ? await decryptSymmetric(encrypted_memo)
            : null,
      });
    });
});

const postPatientSchema = zod.object({
  registration_number: zod.string(),
  date_of_birth: zod.string().date(),
  // 안축장 결과지 자동 입력에서 성별을 못 읽으면 비워 등록한다(나중에 수정에서 채움).
  sex: zod.nativeEnum(sex).optional(),
  ethnicity_id: zod.string().uuid(),
  email: zod.string().email().optional(),
});
router.post(
  "/",
  approvedProfessionalRequired,
  validateRequestBody(postPatientSchema),
  async (req, res) => {
    const data = req.body as zod.infer<typeof postPatientSchema>;

    const trimmedRegistrationNumber = data.registration_number.trim();
    const hash = hashRegistrationNumber(trimmedRegistrationNumber);

    const created = await prisma.patient.create({
      data: {
        sex: data.sex ?? null,
        ethnicity_id: data.ethnicity_id,
        email: data.email,
        encrypted_registration_number: await encryptSymmetric(
          trimmedRegistrationNumber,
        ).then((encrypted) => Uint8Array.from(encrypted)),
        registration_number_hash: hash,
        encrypted_date_of_birth: await encryptSymmetric(
          data.date_of_birth,
        ).then((encrypted) => Uint8Array.from(encrypted)),
        hospital_id: req.healthcare_professional!.hospital_id,
        creator_id: req.authSession!.user_id,
      },
    });

    // Audit the creation with non-PII metadata only. Registration number, date
    // of birth and email are sensitive personal data and are never written to
    // the audit log.
    writeAuditLog({
      ...auditContextFromRequest(req),
      tableName: "patient",
      recordId: created.id,
      action: "CREATE",
      hospitalId: created.hospital_id,
      patientId: created.id,
      newValue: { sex: created.sex, ethnicity_id: created.ethnicity_id },
    }).catch(console.error);

    res.sendStatus(201);
  },
);

const patchPatientSchema = zod.object({
  date_of_birth: zod.string().date().optional(),
  sex: zod.nativeEnum(sex).optional(),
  /** 빈 문자열이면 메모를 지운다. */
  memo: zod.string().max(1000).optional(),
});

router.patch(
  "/:patientId",
  validateRequestBody(patchPatientSchema),
  approvedProfessionalRequired,
  async (req, res) => {
    const patientId = String(req.params.patientId);
    const authorized = await isPatientInHospital(
      patientId,
      req.healthcare_professional!.hospital_id,
    );
    if (!authorized) {
      res.sendStatus(403);
      return;
    }
    const data = req.body as zod.infer<typeof patchPatientSchema>;
    await prisma.patient
      .update({
        where: {
          id: patientId,
        },
        data: {
          encrypted_date_of_birth: data.date_of_birth
            ? await encryptSymmetric(data.date_of_birth).then((encrypted) =>
                Uint8Array.from(encrypted),
              )
            : undefined,
          sex: data.sex,
          encrypted_memo:
            data.memo === undefined
              ? undefined
              : data.memo.trim()
                ? await encryptSymmetric(data.memo.trim()).then((encrypted) =>
                    Uint8Array.from(encrypted),
                  )
                : null,
        },
      })
      .then((updated) => {
        // Record which fields changed; sensitive values (date of birth) are
        // intentionally not stored in the audit log.
        writeAuditLog({
          ...auditContextFromRequest(req),
          tableName: "patient",
          recordId: patientId,
          action: "UPDATE",
          hospitalId: updated.hospital_id,
          patientId,
          changedFields: Object.keys(data).filter(
            (key) => (data as Record<string, unknown>)[key] !== undefined,
          ),
        }).catch(console.error);
        res.sendStatus(200);
      })
      .catch((e) => {
        if (e instanceof PrismaClientKnownRequestError && e.code === "P2025") {
          res.sendStatus(404);
          return;
        }
        throw e;
      });
  },
);

router.delete("/:patientId", hospitalAdminRequired, async (req, res, next) => {
  await prisma.patient
    .delete({
      where: {
        id: String(req.params.patientId),
        hospital_id: req.healthcare_professional!.hospital_id,
      },
    })
    .then((deleted) => {
      writeAuditLog({
        ...auditContextFromRequest(req),
        tableName: "patient",
        recordId: deleted.id,
        action: "DELETE",
        hospitalId: deleted.hospital_id,
        patientId: deleted.id,
        oldValue: {
          sex: deleted.sex,
          ethnicity_id: deleted.ethnicity_id,
          created_at: deleted.created_at,
        },
      }).catch(console.error);
      res.sendStatus(200);
    })
    .catch((e) => {
      if (e instanceof PrismaClientKnownRequestError && e.code === "P2025") {
        res.sendStatus(404);
        return;
      }
      // 보호자 앱 연동이 걸려 있으면 외래키가 삭제를 막는다. 그대로
      // 흘리면 500 이 나가고, 화면에는 아무 설명도 없어 왜 안 되는지
      // 알 수 없다. 무엇을 먼저 해야 하는지 말해 준다.
      if (e instanceof PrismaClientKnownRequestError && e.code === "P2003") {
        res.status(409).json({
          error: "patient is linked to a guardian app",
          code: "app_linked",
        });
        return;
      }
      next(e);
    });
});

/* ------------------------------------------------------------------ *
 * 보호자 앱 연동 현황 / 해제                                          *
 *                                                                    *
 * 연동을 끊는 길이 보호자 앱에만 있었다. 그래서 보호자가 누구인지      *
 * 모르거나 연락이 닿지 않으면 병원은 아무것도 할 수 없었다 - 환자를    *
 * 지우려 해도 연동이 걸려 실패하고, 왜 실패했는지도 화면에 나오지      *
 * 않았다. 병원에도 같은 길을 낸다.                                     *
 * ------------------------------------------------------------------ */

/** GET /api/patient/:patientId/app-links — 이 환자에 붙은 보호자 앱 연동. */
router.get(
  "/:patientId/app-links",
  approvedProfessionalRequired,
  async (req, res) => {
    const patientId = String(req.params.patientId);
    const authorized = await isPatientInHospital(
      patientId,
      req.healthcare_professional!.hospital_id,
    );
    if (!authorized) {
      res.sendStatus(403);
      return;
    }

    const links = await prisma.child_hospital_link.findMany({
      where: {
        patient_id: patientId,
        hospital_id: req.healthcare_professional!.hospital_id,
      },
      orderBy: { linked_at: "desc" },
      include: {
        parent_child_link: {
          select: {
            id: true,
            nickname: true,
            user: { select: { id: true, email: true } },
          },
        },
      },
    });

    res.json(
      links.map((l) => ({
        linkId: l.id,
        childNickname: l.parent_child_link.nickname,
        // 병원이 연락할 수 있어야 해제 전에 사정을 물어볼 수 있다.
        // 이 주소는 애초에 병원이 초대를 보낸 곳이다.
        guardianEmail: l.parent_child_link.user.email,
        linkedAt: l.linked_at.toISOString(),
        status: l.status,
      })),
    );
  },
);

/** DELETE /api/patient/:patientId/app-links/:linkId — 병원이 연동을 끊는다. */
router.delete(
  "/:patientId/app-links/:linkId",
  hospitalAdminRequired,
  async (req, res) => {
    const patientId = String(req.params.patientId);
    const hospitalId = req.healthcare_professional!.hospital_id;
    const authorized = await isPatientInHospital(patientId, hospitalId);
    if (!authorized) {
      res.sendStatus(403);
      return;
    }

    // 병원·환자까지 함께 걸어 둔다. linkId 만 믿으면 남의 병원 연동을
    // 끊을 수 있다.
    const link = await prisma.child_hospital_link.findFirst({
      where: {
        id: String(req.params.linkId),
        patient_id: patientId,
        hospital_id: hospitalId,
      },
      include: {
        parent_child_link: { select: { id: true, user_id: true, nickname: true } },
        hospital: { select: { name: true, name_ko: true } },
      },
    });
    if (link == null) {
      res.sendStatus(404);
      return;
    }

    await prisma.$transaction(async (tx) => {
      await tx.child_hospital_link.delete({ where: { id: link.id } });

      // 보호자 앱의 해제와 같은 뒷정리를 한다(mobile.ts 의 연동 해제).
      // child_hospital_link 만 지우면 user_patient 미러가 남아, 그 아이가
      // 앱에 '웹에서 넘어온 자녀'로 되살아난다 - 보호자는 끊긴 줄 아는데
      // 목록에는 그대로 있는 셈이다.
      //
      // 이 환자를 가리키는 다른 연동이 그 보호자에게 남아 있으면 두지
      // 않는다. 미러는 보호자-환자 하나에 하나뿐이라 먼저 지우면 남은
      // 연동까지 함께 끊는 꼴이 된다.
      const stillLinked = await tx.child_hospital_link.findFirst({
        where: {
          patient_id: link.patient_id,
          parent_child_link: { user_id: link.parent_child_link.user_id },
        },
      });
      if (stillLinked == null) {
        await tx.user_patient.deleteMany({
          where: {
            user_id: link.parent_child_link.user_id,
            patient_id: link.patient_id,
          },
        });
      }
    });

    // 끊는 순간 보호자 앱의 차트에서 이 병원 측정값이 사라진다. 예고 없이
    // 아이 기록 일부가 없어지는 셈이라 반드시 알린다.
    await notify({
      userId: link.parent_child_link.user_id,
      actorUserId: null,
      type: "hospital_unlinked",
      targetType: "child",
      targetId: link.parent_child_link.id,
      title: hospitalDisplayName(link.hospital),
      preview: link.parent_child_link.nickname,
    });

    writeAuditLog({
      ...auditContextFromRequest(req),
      tableName: "child_hospital_link",
      recordId: link.id,
      action: audit_action.DELETE,
      hospitalId,
      patientId,
      oldValue: {
        parent_child_link_id: link.parent_child_link_id,
        linked_at: link.linked_at,
        status: link.status,
      },
    }).catch(console.error);

    res.sendStatus(200);
  },
);

/* ------------------------------------------------------------------ *
 * 연동 초대                                                           *
 *                                                                    *
 * 부모가 병원 등록번호를 입력해 연동하던 방식은 등록번호가 연속된      *
 * 숫자라 대입이 가능했다. 병원이 일회용 링크를 건네는 쪽으로 옮긴다.   *
 * 등록번호 방식은 링크를 잃어버린 사람을 위해 남겨 둔다.               *
 * ------------------------------------------------------------------ */

const linkInviteSchema = zod.object({
  /** 있으면 그 주소로 메일을 보낸다. 없으면 링크·QR 만 돌려준다. */
  email: zod.string().trim().email().max(254).optional(),
});

/** POST /api/patient/:patientId/link-invite — 자기 병원 환자만. */
router.post(
  "/:patientId/link-invite",
  approvedProfessionalRequired,
  validateRequestBody(linkInviteSchema),
  async (req, res) => {
    const patientId = String(req.params.patientId);
    const hospitalId = req.healthcare_professional!.hospital_id;
    if (!(await isPatientInHospital(patientId, hospitalId))) {
      res.sendStatus(403);
      return;
    }

    // 새로 만들면 앞서 준 링크는 못 쓰게 한다. 같은 환자에게 살아 있는
    // 링크가 여럿이면 어느 것이 유효한지 아무도 모른다.
    await prisma.child_link_invite.updateMany({
      where: { patient_id: patientId, used_at: null, revoked_at: null },
      data: { revoked_at: new Date() },
    });

    const body = req.body as zod.infer<typeof linkInviteSchema>;
    const hospital = await prisma.hospital.findUnique({
      where: { id: hospitalId },
      select: { name: true, name_ko: true },
    });

    const invite = await createLinkInvite({
      hospitalId,
      patientId,
      createdBy: req.healthcare_professional!.user_id,
      sentTo: body.email ?? null,
    });

    // 메일이 실패해도 링크는 이미 유효하다. 발급을 되돌리면 화면에 QR 도
    // 못 띄우게 되는데, 그건 메일보다 흔히 쓰는 경로다.
    let emailSent = false;
    if (body.email) {
      try {
        await sendInviteEmail({
          to: body.email,
          hospitalName: hospital ? hospitalDisplayName(hospital) : "",
          url: invite.url,
          expiresAt: invite.expiresAt,
        });
        emailSent = true;
      } catch (e) {
        console.error("[link-invite] email failed", e);
      }
    }

    writeAuditLog({
      ...auditContextFromRequest(req),
      action: audit_action.CREATE,
      tableName: "child_link_invite",
      hospitalId,
      patientId,
    }).catch(console.error);

    res.status(201).json({
      url: invite.url,
      expiresAt: invite.expiresAt.toISOString(),
      // 보냈다고 말하려면 실제로 나갔어야 한다. 실패했는데 "전송됨"이라고
      // 하면 병원은 기다리고 부모는 못 받는다.
      emailSent,
    });
  },
);

export default router;
