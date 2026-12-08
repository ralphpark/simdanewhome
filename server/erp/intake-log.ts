// 메일·DB 오류의 메시지와 스택에는 수신 주소나 원본 입력이 들어갈 수 있다.
export function intakeError(error: unknown) {
  const field = (value: unknown) =>
    typeof value === "string" && /^[A-Za-z0-9_]{1,48}$/.test(value) ? value : undefined;
  if (!error || typeof error !== "object") return { name: "UnknownError" };
  const e = error as { name?: unknown; code?: unknown; cause?: { code?: unknown } };
  const code = field(e.code) ?? field(e.cause?.code);
  return { name: field(e.name) ?? "UnknownError", ...(code && { code }) };
}

const fieldTables = new Set([
  "erp_site_assets",
  "erp_visits",
  "erp_visit_reason_history",
  "erp_asset_replacements",
  "erp_visit_reminders",
  "erp_closed_days",
  "erp_visit_rules",
  "erp_visit_occurrence_links",
  "erp_visit_generation",
  "erp_visit_checks",
  "erp_field_photos",
  "erp_visit_reports",
  "erp_visit_deliveries",
  "erp_visit_drive_copies",
  "erp_visit_recipients",
  "erp_visit_extras", "erp_service_requests","erp_request_visits","erp_visit_surveys","erp_survey_opt_outs",
  "erp_costs", "erp_cost_channels", "erp_cost_settings",
]);
let warnedFieldSchema = false;
export function fieldSchemaPending(error: unknown) {
  const outer = error as {
    code?: string;
    message?: string;
    cause?: { code?: string; message?: string; table?: string };
    table?: string;
  } | null;
  const pg = outer?.cause?.code ? outer.cause : outer;
  if (pg?.code !== "42P01") return false;
  const m =
    /^(?:relation )?"(?:public\.)?([a-z_]+)" (?:does not exist|(?:이름의 )?릴레이션(?:\(relation\))?이 (?:존재하지 않습니다|없습니다))/
      .exec(pg.message ?? "");
  const table = pg.table ?? m?.[1];
  if (!table || !fieldTables.has(table)) return false;
  if (!warnedFieldSchema) {
    console.warn("[ERP 현장 SQL 준비 중]", table);
    warnedFieldSchema = true;
  }
  return true;
}
