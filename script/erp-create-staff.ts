import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { sql } from "drizzle-orm";
import { erpActivity, erpStaff } from "../shared/erp-schema";
import { loginName, passwordInput, staffNameInput } from "../shared/erp-validation";

class SetupProblem extends Error {}
const usage = `사용법
  npx tsx --env-file=.env script/erp-create-staff.ts
  npx tsx --env-file=.env script/erp-create-staff.ts --unlock <login>

처음 사용할 ERP 대표 계정 한 개를 만듭니다. DATABASE_URL이 필요합니다.
터미널에서 아이디·이름을 입력하고, 화면에 표시되지 않는 비밀번호를 두 번 입력하세요.
이후 직원은 ERP 설정에서 추가할 수 있습니다.
  --unlock <login>  계정 잠금과 로그인 실패 횟수를 초기화하고 활동 기록을 남깁니다.
  --help, -h  사용법 표시`;

async function promptAccount() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new SetupProblem("대화형 터미널에서 실행해 주세요.");
  let muted = false;
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!muted) process.stdout.write(chunk);
      done();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  const controller = new AbortController();
  const abort = () => controller.abort();
  rl.on("SIGINT", abort);
  rl.on("close", abort);
  async function askHidden(label: string) {
    process.stdout.write(label);
    muted = true;
    try {
      return await rl.question("", { signal: controller.signal });
    } finally {
      muted = false;
      process.stdout.write("\n");
    }
  }
  try {
    const login = loginName.safeParse(await rl.question("아이디: ", { signal: controller.signal }));
    if (!login.success) throw new SetupProblem("아이디는 소문자·숫자·점·밑줄·붙임표로 3~30자를 입력해 주세요.");
    const name = staffNameInput.safeParse(await rl.question("이름: ", { signal: controller.signal }));
    if (!name.success) throw new SetupProblem(name.error.issues[0].message);
    const password = await askHidden("비밀번호: ");
    if (!passwordInput.safeParse(password).success) throw new SetupProblem("비밀번호를 10~256자로 입력해 주세요.");
    if (password !== await askHidden("비밀번호 확인: ")) throw new SetupProblem("두 비밀번호가 다릅니다.");
    const { hashPassword } = await import("../server/erp/auth");
    return { login: login.data, name: name.data, passwordHash: await hashPassword(password) };
  } finally {
    rl.close();
    output.end();
  }
}

async function main() {
  const { values } = parseArgs({ options: { help: { type: "boolean", short: "h" }, unlock: { type: "string" } } });
  if (values.help) { console.log(usage); return; }
  if (values.unlock !== undefined && !loginName.safeParse(values.unlock).success) {
    throw new SetupProblem("잠금을 해제할 직원 아이디를 확인해 주세요.");
  }
  if (!process.env.DATABASE_URL) throw new SetupProblem("DATABASE_URL을 설정해 주세요.");
  if (values.unlock !== undefined) {
    const { db, pool } = await import("../server/db");
    try {
      const { DrizzleErpStore } = await import("../server/erp/store");
      if (!await new DrizzleErpStore(db).unlockStaff(values.unlock.trim())) throw new SetupProblem("해당 직원 계정을 찾을 수 없습니다.");
      console.log("계정 잠금과 로그인 실패 횟수를 초기화했습니다.");
    } finally {
      await pool.end();
    }
    return;
  }
  const account = await promptAccount();
  const { db, pool } = await import("../server/db");
  try {
    await db.transaction(async tx => {
      // Serialize the empty-table check with every other first-account creation.
      await tx.execute(sql`LOCK TABLE erp_staff IN SHARE ROW EXCLUSIVE MODE`);
      if ((await tx.select({ id: erpStaff.id }).from(erpStaff).limit(1)).length) {
        throw new SetupProblem("이미 직원이 있습니다. ERP 설정에서 직원을 관리해 주세요.");
      }
      const [owner] = await tx.insert(erpStaff).values({ ...account, role: "owner" }).returning({ id: erpStaff.id });
      await tx.insert(erpActivity).values({ entity: "staff", entityId: owner.id, action: "create" });
    });
    console.log("대표 계정을 만들었습니다. /erp/login에서 로그인하세요.");
  } finally {
    await pool.end();
  }
}
void main().catch(error => {
  console.error(error instanceof SetupProblem ? error.message : "계정 생성에 실패했습니다. 터미널과 ERP DB 설정을 확인해 주세요.");
  process.exitCode = 1;
});
