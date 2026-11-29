import { parseArgs } from "node:util";
import { createNotionRequest } from "../server/erp/notion-client";
import { discoverChannels, ImportProblem, runNotionImport } from "../server/erp/notion-import";

const usage = `사용법
  npx tsx --env-file=.env script/notion-import.ts [--dry-run] [--channels-source UUID]

노션 거래처·현장·채널을 ERP로 가져옵니다. NOTION_TOKEN과 DATABASE_URL이 필요합니다.
  --dry-run              원본을 검증하고 DB와 비교하여 생성·수정·동일·건너뜀 건수를 출력
  --channels-source UUID ‘채널·결제’ 동명 데이터 소스가 여럿이면 가져올 소스를 지정
  --help, -h             사용법 표시

검증 문제가 있으면 해당 페이지 ID와 칸을 표시합니다. 노션 칸 이름과 모든 페이지가 유효할 때 한 번에 반영합니다.
지난 이관 후 ERP에서 수정·보관·복원한 행은 건너뜁니다.`;

async function main() {
  const { values } = parseArgs({ options: {
    help: { type: "boolean", short: "h" }, "dry-run": { type: "boolean" }, "channels-source": { type: "string" },
  } });
  if (values.help) { console.log(usage); return; }
  if (!process.env.NOTION_TOKEN || !process.env.DATABASE_URL) throw new ImportProblem("NOTION_TOKEN과 DATABASE_URL을 설정해 주세요.");
  const request = createNotionRequest(process.env.NOTION_TOKEN);
  const channelSource = values["channels-source"] ?? await discoverChannels(request);
  const labels = { client: "거래처", site: "현장", channel: "채널" } as const;
  const dryRun = Boolean(values["dry-run"]);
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
