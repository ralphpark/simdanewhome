import { parseArgs } from "node:util";
import { createNotionRequest } from "../server/erp/notion-client";
import { discoverChannels, ImportProblem, readSource, runNotionImport } from "../server/erp/notion-import";
import { BILLING_DATA_SOURCE_ID } from "../server/erp/notion-schema";
import { convertBill } from "../server/erp/notion-bills";
import { billStatusLabels } from "../shared/erp-options";

const usage = `사용법
  npx tsx --env-file=.env script/notion-import.ts [--dry-run] [--channels-source UUID]

  npx tsx script/notion-import.ts --only bills [--dry-run] [--bill-environment test|live]

노션 거래처·현장·채널 또는 청구를 ERP로 가져옵니다. NOTION_TOKEN과 DATABASE_URL이 필요합니다.
  --dry-run              원본을 검증하고 DB와 비교하여 생성·수정·동일·건너뜀 건수를 출력
  --channels-source UUID ‘채널·결제’ 동명 데이터 소스가 여럿이면 가져올 소스를 지정
  --only bills           거래처·현장·채널 대신 청구만 이관
  --bill-environment     이 원본의 기존 시도 전부에 대해 확인한 환경(test 또는 live). 미지정 시 미결은 확인 필요
  --help, -h             사용법 표시

검증 문제가 있으면 해당 페이지 ID와 칸을 표시합니다. 노션 칸 이름과 모든 페이지가 유효할 때 한 번에 반영합니다.
지난 이관 후 ERP에서 수정·보관·복원한 행은 건너뜁니다.`;

async function main() {
  const { values } = parseArgs({ options: {
    only: { type: "string" }, "bill-environment": { type: "string" }, help: { type: "boolean", short: "h" }, "dry-run": { type: "boolean" }, "channels-source": { type: "string" },
  } });
  if (values.help) { console.log(usage); return; }
  if (!process.env.NOTION_TOKEN || !process.env.DATABASE_URL) throw new ImportProblem("NOTION_TOKEN과 DATABASE_URL을 설정해 주세요.");
  const request = createNotionRequest(process.env.NOTION_TOKEN);
  const dryRun = Boolean(values["dry-run"]);
  if (values.only !== undefined && values.only !== "bills") throw new ImportProblem("--only에는 bills를 입력해 주세요.");
  if (values.only === "bills") {
    if (values["channels-source"]) throw new ImportProblem("청구 이관에는 채널 소스를 지정할 수 없습니다.");
    const environment = values["bill-environment"] ?? null;
    if (environment !== null && environment !== "test" && environment !== "live") throw new ImportProblem("발행 환경은 test 또는 live여야 합니다.");
    const { pages, issues } = await readSource(request, BILLING_DATA_SOURCE_ID, "bill");
    for (const issue of issues) console.error(`청구 ${issue.sourceId} · ${issue.field} · ${issue.reason}`);
    if (issues.length) throw new ImportProblem("청구 원본 칸의 대응을 확인해 주세요.");
    const rows = [];
    let invalid = 0;
    for (const page of pages) {
      try { rows.push(convertBill(page)); }
      catch (error) {
        if (!(error instanceof ImportProblem)) throw error;
        console.error(error.message);
        invalid++;
      }
    }
    if (invalid) throw new ImportProblem(`청구 ${invalid}건의 원본을 확인해 주세요. 반영하지 않았습니다.`);
    const { importBills } = await import("../server/erp/notion-bill-store");
    const { db, pool } = await import("../server/db");
    try {
      const { steps, nextBillNumber } = await importBills(db, rows, dryRun, environment);
      const counts = { create: 0, update: 0, unchanged: 0, protected: 0 };
      const totals = new Map<string, { count: number; missing: number; sum: bigint }>();
      for (const step of steps) {
        counts[step.action]++;
        for (const warning of step.warnings) console.warn(`이관 경고 · 청구 ${step.sourceId} · ${warning}`);
        const key = [step.writtenOn?.slice(0,7) ?? "작성월 미상",billStatusLabels[step.status]].join(" · ");
        const group = totals.get(key) ?? { count: 0, missing: 0, sum: BigInt(0) };
        group.count++;
        if (step.supplyAmount === null) group.missing++;
        else group.sum += BigInt(step.supplyAmount);
        totals.set(key,group);
        if (!step.clientId || step.status === "review" || step.action === "protected") {
          console.log(`청구 ${step.sourceId} · ${billStatusLabels[step.status]}${step.clientId ? "" : " · 거래처 미연결"}${step.action === "protected" ? " · 보호" : ""}`);
        }
      }
      console.log(dryRun ? "청구 이관 미리보기" : "청구 이관 완료");
      if (nextBillNumber !== null) console.log(`${dryRun ? "이관 후 예상 다음 청구번호" : "다음 청구번호"} · ERP-${nextBillNumber}`);
      console.log(`생성 ${counts.create}건 · 수정 ${counts.update}건 · 동일 ${counts.unchanged}건 · 보호 ${counts.protected}건`);
      for (const [key,g] of totals) console.log(`${key} · ${g.count}건 · 확인된 공급가액 ${g.sum}원 · 금액 미상 ${g.missing}건`);
    } finally { await pool.end(); }
    return;
  }
  if (values["bill-environment"]) throw new ImportProblem("발행 환경은 --only bills와 함께 지정해 주세요.");
  const channelSource = values["channels-source"] ?? await discoverChannels(request);
  const labels = { client: "거래처", site: "현장", channel: "채널", bill: "청구" } as const;
  const { steps, issues } = await runNotionImport(request, channelSource, dryRun, async (groups, preview) => {
    const { db, pool } = await import("../server/db");
    try {
      const { importGroups } = await import("../server/erp/notion-import-store");
      return await importGroups(db, groups, preview);
    } finally {
      await pool.end();
    }
  }, issue => console.error(`경고 · ${labels[issue.entity]} ${issue.sourceId} · ${issue.field} · ${issue.reason}`));
  console.log(dryRun ? "이관 미리보기" : "이관 완료");
  for (const entity of ["client", "site", "channel"] as const) {
    const count = { create: 0, update: 0, unchanged: 0, protected: 0 };
    for (const step of steps.filter(row => row.entity === entity)) {
      count[step.action]++;
      if (step.action === "protected") console.log(`${labels[entity]} ${step.sourceId} · ERP에서 수정됨, 건너뜀`);
    }
    console.log(`${labels[entity]} · 생성 ${count.create}건 · 수정 ${count.update}건 · 동일 ${count.unchanged}건 · 건너뜀 ${count.protected}건`);
  }
  console.log(`검증 문제 ${issues.length}건`);
  if (issues.length) process.exitCode = 1;
}
void main().catch(error => {
  // Database driver exceptions can contain the full query parameters.
  console.error(error instanceof ImportProblem ? error.message : "이관에 실패했습니다. 실행 옵션·노션 연결·ERP DB 설정을 확인해 주세요.");
  process.exitCode = 1;
});
