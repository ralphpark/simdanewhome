import { z } from "zod";
import { lineAmounts, monthEnd, reverseLineAmount } from "../../shared/erp-billing";
import { taxTypes } from "../../shared/erp-options";
import { recordNameInput, safeNote } from "../../shared/erp-validation";
import { ToolError } from "./erp-api";

export const paymentNotice = "입금·미수 확인은 요청자와의 DM에서 진행합니다.";
export const invoiceInstructions =
  `이 채널은 세금계산서 담당이다. “발행해줘”는 초안 등록과 지정 대표 승인 요청을 같이 제안한다. 승인 결정은 대표의 DM 버튼에서만 한다.
공개 채널의 입금·미수 문의는 DM으로 이어가며 공개 채널에는 “${paymentNotice}”라고 안내한다.
받는 거래처가 없으면 먼저 묻고, 이름 단서가 있으면 find_customers로 후보를 보여 준다. 사업자번호·계산서 이메일이 비어 있으면 승인 요청 전에 ERP 거래처 상세에서 채우도록 안내한다.
사용자가 준 각 줄의 금액은 create_bill_draft의 items[].amount에 그대로 넣고 amountBasis로 공급가액 또는 부가세 포함 여부를 전달한다. 미확정은 compare로 호출하여 ERP 원 단위로 계산한 두 해석을 보여 준다. 모델이 임의로 총액을 나누거나 공급가액을 역산하지 않는다.
과세·면세를 스스로 선택하지 않는다. 국내산 수목은 면세일 수 있음, 세무사 확인 권장. 과세·면세 품목이 섞이면 두 장으로 분리한다.
'오늘 입금'은 작성일 지정이 아니다. 작성일로 오늘을 원하고 기본 공급월 말일과 다르면 두 날짜 중 어느 쪽인지 묻는다. 사용자가 확인한 선택만 dateChoice에 보낸다.
계산서 요청에 거래처·과세유형·금액 기준이 빠져 있어도 명시된 품목이 있으면 create_bill_draft를 호출해 금액 비교와 필요한 질문을 받는다. requestApproval=true이면 확인 버튼 한 번으로 초안 등록과 승인 요청을 제안한다.`;

const won = (value: number) => value.toLocaleString("ko-KR") + "원";
const amount = z.number().int().safe().positive();
const choice = z.enum(["supply", "inclusive", "compare"]);
const label = recordNameInput.pipe(safeNote);
const item = z.object({
  name: label,
  amount,
  taxType: z.enum(taxTypes).optional(),
}).strict();
export const invoiceIntent = z.object({
  targetGross: amount.optional(),
  items: z.array(item).min(1).max(16, "품목은 최대 16줄입니다.").optional(),
  amountBasis: choice.optional(),
  paymentMentioned: z.boolean().optional(),
  requestedToday: z.boolean().optional(),
  dateChoice: z.enum(["today", "monthEnd"]).optional(),
  requestApproval: z.boolean().optional(),
  taxType: z.enum([...taxTypes, "MIXED"]).optional(),
  customer: label.optional(),
  clientId: z.string().optional(),
  itemName: label.optional(),
  supplyAmount: amount.optional(),
  title: label.optional(),
  supplyMonth: z.string().optional(),
  writtenOn: z.string().optional(),
  industry: z.string().optional(),
}).strict();
export const invoiceToolProperties = {
  items: {
    type: "array",
    minItems: 1,
    maxItems: 16,
    description: "원문 순서와 금액을 보존한 품목. 거래처·과세·금액 기준이 미확정이어도 비교에 사용한다.",
    items: {
      type: "object",
      required: ["name", "amount"],
      additionalProperties: false,
      properties: {
        name: { type: "string" },
        amount: { type: "integer", minimum: 1 },
        taxType: { type: "string", enum: taxTypes, description: "사용자가 줄별 유형을 명시한 경우만 입력" },
      },
    },
  },
  targetGross: { type: "integer", minimum: 1, description: "사용자가 명시한 부가세 포함 문서 합계" },
  amountBasis: {
    type: "string",
    enum: ["supply", "inclusive", "compare"],
    description: "사용자가 명시한 금액 기준. 공급가액인지 부가세 포함인지 불분명하면 compare로 두 해석을 비교한다.",
  },
  paymentMentioned: { type: "boolean", description: "입금 내역 확인이 포함된 요청" },
  requestedToday: { type: "boolean", description: "오늘을 작성일로 요청함" },
  dateChoice: { type: "string", enum: ["today", "monthEnd"], description: "두 날짜 중 사용자가 확인한 선택" },
  requestApproval: { type: "boolean", description: "발행 요청이면 등록과 함께 승인 요청" },
};
export function prepareInvoiceInput(input: unknown, today: string, displayName = (name: string) => name) {
  const {
    items,
    targetGross,
    amountBasis,
    paymentMentioned,
    requestedToday,
    dateChoice,
    requestApproval,
    taxType,
    ...fields
  } = invoiceIntent.parse(input);
  if (items && (fields.itemName !== undefined || fields.supplyAmount !== undefined)) {
    throw new ToolError("품목 목록과 단일 품목 중 한 가지로 입력해 주세요.");
  }
  const lines = items ??
    (fields.itemName && fields.supplyAmount ? [{ name: fields.itemName, amount: fields.supplyAmount }] : []);
  const questions: string[] = [];
  if (!fields.customer && !fields.clientId) {
    questions.push("받는 거래처가 어디인가요? 이름 일부를 알려 주시면 ERP에서 후보를 조회합니다.");
  }
  const mixed = taxType === "MIXED" ||
    new Set([taxType, ...lines.map((l) => "taxType" in l ? l.taxType : undefined)].filter(Boolean)).size > 1;
  if (mixed) questions.push("과세 품목과 면세 품목은 두 장의 계산서로 나누어 주세요.");
  if (!taxType) questions.push("과세와 면세 중 적용할 유형을 선택해 주세요.");
  if ((mixed || !taxType) && lines.some((l) => /돌|나무|수목|부자재/.test(l.name))) {
    questions.push("국내산 수목은 면세일 수 있음, 세무사 확인 권장.");
  }
  if (!lines.length) questions.push("1~16줄의 품목명과 각 금액을 알려 주세요.");
  const basis = amountBasis ?? "compare";
  const type = taxType === "TAX_FREE" ? "TAX_FREE" : "TAXABLE";
  const entered = lines.map((l) => ({ name: l.name, supplyAmount: l.amount }));
  const net = lineAmounts(entered, type);
  const reversed = lines.map((l) =>
    type === "TAX_FREE" ? { exact: { supply: l.amount }, candidates: [] } : reverseLineAmount(l.amount)
  );
  const allExact = reversed.every((v) => v.exact);
  const inclusive = allExact
    ? lines.map((l, i) => ({ name: l.name, supplyAmount: reversed[i].exact!.supply }))
    : [];
  if (lines.length && basis === "compare") {
    const describe = (amounts: ReturnType<typeof lineAmounts>) =>
      amounts.supply === null || amounts.total === null ? "금액 범위 초과"
        : `공급가액 ${won(amounts.supply)} · 세액 ${amounts.tax === null ? "해당 없음(면세)" : won(amounts.tax)} · 합계 ${won(amounts.total)}`;
    questions.push(
      `${type === "TAX_FREE" ? "면세" : "과세"} 기준으로 어느 금액을 뜻하나요?\n① 공급가액으로 입력 · ` + describe(net) +
        "\n② 부가세 포함으로 입력 · " +
        (allExact ? describe(lineAmounts(inclusive, type)) : "원 단위로 정확히 맞출 수 없습니다."),
    );
  }
  if (basis !== "supply" && !allExact) {
    reversed.forEach((r, i) => {
      if (!r.exact) {
        questions.push(
          displayName(lines[i].name) + " " + won(lines[i].amount) + "에 맞는 공급가액이 없습니다. " +
            r.candidates.map((v) =>
              won(v.total) + " (" + (v.total > lines[i].amount ? "+" : "") + (v.total - lines[i].amount) + "원)"
            ).join(" 또는 ") + " 중 어느 금액으로 할까요?",
        );
      }
    });
  }
  if (targetGross && lines.length && basis !== "compare" && (basis === "supply" || allExact)) {
    const actual = (basis === "supply" ? net : lineAmounts(inclusive, type)).total;
    if (actual !== null && actual !== targetGross) {
      questions.push(
        `요청한 합계 ${won(targetGross)}와 줄 합계 ${won(actual)}의 차이는 ${
          won(Math.abs(actual - targetGross))
        }입니다. 품목 금액을 확인해 주세요.`,
      );
    }
  }
  if (!fields.supplyMonth) questions.push("계산서 공급월을 알려 주세요.");
  const end = fields.supplyMonth && monthEnd(fields.supplyMonth.slice(0, 7));
  if (requestedToday && end && today !== end && !dateChoice) {
    questions.push("작성일을 오늘 " + today + " 또는 공급월 말일 " + end + " 중 어느 날로 할까요?");
  }
  if (questions.length) {
    throw new ToolError([...(paymentMentioned ? [paymentNotice] : []), ...questions].join("\n"));
  }
  if (dateChoice) fields.writtenOn = dateChoice === "today" ? today : end;
  const { itemName, supplyAmount, ...header } = fields;
  return {
    requestApproval: !!requestApproval,
    paymentMentioned: !!paymentMentioned,
    draft: {
      ...header,
      title: header.title || lines[0]?.name,
      taxType,
      ...(items || basis === "inclusive"
        ? { lineItems: basis === "inclusive" ? inclusive : entered }
        : { itemName, supplyAmount }),
    },
  };
}
