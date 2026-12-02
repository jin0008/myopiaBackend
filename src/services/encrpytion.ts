import { KeyManagementServiceClient } from "@google-cloud/kms";

// `fast-crc32c` is a native addon that can crash on import on some
// architectures. It is only needed for the KMS integrity checks, so load it
// lazily — this lets the server boot in environments where encryption is never
// exercised (e.g. local testing) without pulling in the native module.
let crc32cModule: typeof import("fast-crc32c") | null = null;
function crc32c(): typeof import("fast-crc32c") {
  if (crc32cModule == null) {
    crc32cModule = require("fast-crc32c") as typeof import("fast-crc32c");
  }
  return crc32cModule!;
}

const client = new KeyManagementServiceClient();

// Resolve the KMS key path lazily so the server can boot without GOOGLE_CLOUD_*
// env vars (e.g. local testing). The check only fires when encryption is
// actually used.
function getKeyName(): string {
  const projectId = process.env.GOOGLE_CLOUD_PROJECT_ID;
  const locationId = process.env.GOOGLE_CLOUD_LOCATION_ID;
  const keyRingId = process.env.GOOGLE_CLOUD_KEY_RING_ID;
  const cryptoKeyId = process.env.GOOGLE_CLOUD_CRYPTO_KEY_ID;

  if (!projectId || !locationId || !keyRingId || !cryptoKeyId) {
    throw new Error("Missing environment variables");
  }
  return client.cryptoKeyPath(projectId, locationId, keyRingId, cryptoKeyId);
}

export async function encryptSymmetric(
  plainText: string | Buffer | Uint8Array,
): Promise<Uint8Array> {
  const plainTextBuffer = Buffer.from(plainText);
  const plaintextCrc32c = crc32c().calculate(plainTextBuffer);

  const [encryptResponse] = await client.encrypt({
    name: getKeyName(),
    plaintext: plainTextBuffer,
    plaintextCrc32c: {
      value: plaintextCrc32c,
    },
  });

  const ciphertext = encryptResponse.ciphertext as Buffer;

  // Optional, but recommended: perform integrity verification on encryptResponse.
  // For more details on ensuring E2E in-transit integrity to and from Cloud KMS visit:
  // https://cloud.google.com/kms/docs/data-integrity-guidelines
  if (!encryptResponse.verifiedPlaintextCrc32c) {
    throw new Error("Encrypt: request corrupted in-transit");
  }
  if (
    crc32c().calculate(ciphertext) !==
    Number(encryptResponse.ciphertextCrc32c?.value)
  ) {
    throw new Error("Encrypt: response corrupted in-transit");
  }

  return Uint8Array.from(ciphertext);
}

// KMS 는 호출마다 요금이 붙는다(11월 644만 건). 병원 환자 목록처럼 같은
// 암호문을 매번 다시 푸는 경로가 대부분이라, 푼 결과를 메모리에 잠깐 기억한다.
// 같은 암호문은 항상 같은 평문이므로 내용이 틀릴 일은 없다. 진행 중인 요청도
// 같이 나눠 쓰려고 Promise 를 담고, 실패하면 지운다.
// 평문 개인정보가 메모리에 오래 남지 않도록, 처음 푼 때부터 10분이 지나면
// 다시 써도 연장하지 않고 지운다(서버가 털렸을 때 남는 범위를 줄이려고).
// 큰 병원 목록 한 번(환자 수 × 3칸)이 다 들어가야 다음 조회에 맞는다.
// 항목당 수백 바이트라 꽉 차도 수십 MB.
// ponytail: 프로세스 메모리, 서버 여러 대로 늘리면 각자 따로 채워진다.
const DECRYPT_CACHE_MAX = 100_000;
const DECRYPT_CACHE_TTL_MS = 10 * 60 * 1000;
const decryptCache = new Map<string, { value: Promise<string>; expiresAt: number }>();

function rememberDecrypted(key: string, value: Promise<string>): void {
  decryptCache.delete(key);
  decryptCache.set(key, { value, expiresAt: performance.now() + DECRYPT_CACHE_TTL_MS });
  if (decryptCache.size > DECRYPT_CACHE_MAX) {
    decryptCache.delete(decryptCache.keys().next().value!);
  }
}

// 넣은 순서 = 만료 순서(TTL 고정, 시계는 거꾸로 안 가는 performance.now)라 앞에서부터 지난 것만 지우면 된다.
function sweepExpiredDecrypted(now = performance.now()): void {
  for (const [key, entry] of decryptCache) {
    if (entry.expiresAt > now) break;
    decryptCache.delete(key);
  }
}
// 아무도 안 불러도 10분 지난 평문은 지워지게 1분마다 청소한다.
setInterval(sweepExpiredDecrypted, 60 * 1000).unref();

/** 2FA 비밀처럼 메모리에 남기면 안 되는 값은 `{ cache: false }`. */
export async function decryptSymmetric(
  ciphertext: Uint8Array | Buffer | string,
  { cache = true }: { cache?: boolean } = {},
): Promise<string> {
  const ciphertextBuffer = Buffer.from(ciphertext);
  if (!cache) return decryptWithKms(ciphertextBuffer);
  const key = ciphertextBuffer.toString("base64");
  const cached = decryptCache.get(key);
  if (cached && cached.expiresAt > performance.now()) return cached.value;
  const pending = decryptWithKms(ciphertextBuffer);
  rememberDecrypted(key, pending);
  pending.catch(() => {
    if (decryptCache.get(key)?.value === pending) decryptCache.delete(key);
  });
  return pending;
}

async function decryptWithKms(ciphertextBuffer: Buffer): Promise<string> {
  const ciphertextCrc32c = crc32c().calculate(ciphertextBuffer);

  const [decryptResponse] = await client.decrypt({
    name: getKeyName(),
    ciphertext: ciphertextBuffer,
    ciphertextCrc32c: {
      value: ciphertextCrc32c,
    },
  });

  const plaintext = decryptResponse.plaintext as Buffer;

  // Optional, but recommended: perform integrity verification on decryptResponse.
  // For more details on ensuring E2E in-transit integrity to and from Cloud KMS visit:
  // https://cloud.google.com/kms/docs/data-integrity-guidelines
  if (
    crc32c().calculate(plaintext) !==
    Number(decryptResponse.plaintextCrc32c?.value)
  ) {
    throw new Error("Decrypt: response corrupted in-transit");
  }

  return plaintext.toString("utf-8");
}

/** 비어 있을 수 있는 칸(환자 생년월일 등). 비었으면 null. */
export async function decryptOptional(ciphertext: Uint8Array | null): Promise<string | null> {
  return ciphertext == null ? null : decryptSymmetric(ciphertext);
}
