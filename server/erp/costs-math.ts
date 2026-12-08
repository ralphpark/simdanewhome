import { plusDays } from "../../shared/erp-subscriptions";
import type { ChannelCosts, CostCurrency, CostCycle, CostMoney, CostSummary } from "../../shared/erp-costs";

// 날짜는 한국 날짜 'YYYY-MM-DD' 문자열로만 다룬다. 시각대 변환을 하지 않는다.
export type CostBasis = {
  cycle: CostCycle; currency: CostCurrency; amount: string; anchorOn: string;
  autoRenew: boolean; archivedAt: string | null; channelIds: string[];
};
const parts = (day: string) => day.split("-").map(Number) as [number, number, number];
const pad = (n: number, w = 2) => String(n).padStart(w, "0");
// 결제 기준일의 원래 일을 유지하고, 그 달에 없는 날이면 말일로 맞춘다(1/31 → 2/28 → 3/31).
export function shiftMonths(anchor: string, months: number) {
  const [y, m, d] = parts(anchor), index = y * 12 + m - 1 + months, year = Math.floor(index / 12), month = index - year * 12 + 1;
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${pad(year, 4)}-${pad(month)}-${pad(Math.min(d, last))}`;
}
const step = (cycle: CostCycle) => cycle === "monthly" ? 1 : 12;
// 결제일은 기준일부터 주기만큼 앞으로 굴린 날들이다. 기준일이 미래면 그날이 첫 결제다.
export function nextPayment(anchor: string, cycle: CostCycle, from: string) {
  if (anchor >= from) return anchor;
  const [ay, am] = parts(anchor), [fy, fm] = parts(from), s = step(cycle);
  let k = Math.floor(((fy - ay) * 12 + fm - am) / s), next = shiftMonths(anchor, k * s);
  while (next < from) next = shiftMonths(anchor, ++k * s);
  return next;
}
export function paymentsBetween(anchor: string, cycle: CostCycle, from: string, to: string) {
  const days: string[] = [];
  for (let day = nextPayment(anchor, cycle, from); day <= to; day = nextPayment(anchor, cycle, plusDays(day, 1))) days.push(day);
  return days;
}
export const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86_400_000);

const cents = (n: number) => Math.round(n * 100) / 100;
// 환율이 없으면 달러는 원화로 바꾸지 않는다(추측 금지). 원화는 원 단위로 반올림한다.
export function money(amount: number, currency: CostCurrency, rate: number | null): CostMoney {
  if (currency === "KRW") return { krw: Math.round(amount), usd: 0 };
  return rate ? { krw: Math.round(amount * rate), usd: 0 } : { krw: 0, usd: cents(amount) };
}
function add(total: CostMoney, part: CostMoney) {
  total.krw += part.krw;
  total.usd = cents(total.usd + part.usd);
}
const monthlyAmount = (c: CostBasis) => Number(c.amount) / (c.cycle === "monthly" ? 1 : 12);
export function monthlyValue(c: CostBasis, rate: number | null) {
  const value = money(monthlyAmount(c), c.currency, rate);
  return {
    monthlyKrw: c.currency === "USD" && !rate ? null : value.krw,
    monthlyUsd: c.currency === "USD" ? cents(monthlyAmount(c)) : null,
  };
}
export function monthEnd(day: string) {
  return plusDays(shiftMonths(day.slice(0, 8) + "01", 1), -1);
}
export function costSummary(costs: CostBasis[], rate: number | null, today: string): CostSummary {
  const zero = () => ({ krw: 0, usd: 0 });
  const s: CostSummary = { monthly: zero(), thisMonth: { ...zero(), count: 0 }, within30: { ...zero(), count: 0 }, annual: zero() };
  const start = today.slice(0, 8) + "01", end = monthEnd(today), soon = plusDays(today, 30);
  for (const c of costs) {
    if (c.archivedAt) continue;
    const amount = Number(c.amount), once = money(amount, c.currency, rate);
    add(s.monthly, money(monthlyAmount(c), c.currency, rate));
    add(s.annual, money(amount * (c.cycle === "monthly" ? 12 : 1), c.currency, rate));
    for (const [bucket, from, to] of [[s.thisMonth, start, end], [s.within30, today, soon]] as const) {
      const n = paymentsBetween(c.anchorOn, c.cycle, from, to).length;
      bucket.count += n;
      for (let i = 0; i < n; i++) add(bucket, once);
    }
  }
  return s;
}
// 여러 사이트가 함께 쓰는 비용은 연결 사이트 수로 똑같이 나눈다. 연결이 없는 공통 비용은 빼고, 반올림은 채널 합계에서 한 번만 한다.
export function channelShares(costs: CostBasis[], rate: number | null): ChannelCosts {
  const raw = new Map<string, { krw: number; usd: number }>();
  for (const c of costs) {
    if (c.archivedAt || !c.channelIds.length) continue;
    const amount = monthlyAmount(c) / c.channelIds.length;
    for (const id of c.channelIds) {
      const sum = raw.get(id) ?? { krw: 0, usd: 0 };
      if (c.currency === "KRW") sum.krw += amount;
      else if (rate) sum.krw += amount * rate;
      else sum.usd += amount;
      raw.set(id, sum);
    }
  }
  return {
    rateMissing: !rate,
    channels: Object.fromEntries(Array.from(raw, ([id, v]) => [id, { krw: Math.round(v.krw), usd: cents(v.usd) }])),
  };
}
// 첫 화면 카드: 30일 안에 결제될 연 결제 전부와 자동 갱신이 꺼진 월 결제.
export function needsAttention(c: CostBasis, today: string) {
  return !c.archivedAt && nextPayment(c.anchorOn, c.cycle, today) <= plusDays(today, 30) && (c.cycle === "yearly" || !c.autoRenew);
}
