// npx ts-node --transpile-only scripts/check-admin-ip.ts
import assert from "assert";
import { ipAllowed } from "../src/lib/adminGuard";

assert.equal(ipAllowed("1.2.3.4", []), true, "목록이 비면 제한 없음");
assert.equal(ipAllowed("1.2.3.4", ["1.2.3.4"]), true);
assert.equal(ipAllowed("::ffff:1.2.3.4", ["1.2.3.4"]), true, "IPv4-mapped");
assert.equal(ipAllowed("1.2.3.5", ["1.2.3.4"]), false);
assert.equal(ipAllowed("10.0.0.77", ["10.0.0.0/24"]), true);
assert.equal(ipAllowed("10.0.1.1", ["10.0.0.0/24"]), false);
assert.equal(ipAllowed("8.8.8.8", ["0.0.0.0/0"]), true);
assert.equal(ipAllowed(undefined, ["1.2.3.4"]), false);
assert.equal(ipAllowed("1.2.3.4", ["1.2.3.4/33"]), false, "잘못된 규칙은 통과 아님");
console.log("admin ip ok");
