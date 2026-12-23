// 付款方式（回款方式）：once 一次性付款 / installment 分批付款。
// 分批付款有两种模式：
// - yearly：一次性订阅多年的项目，默认按年自动均分（批次数 = 订阅年限）；
// - custom：手填批次数与每批金额；非多年项目只能走这种。
import { formatMoney } from './format.js';

export const PAYMENT_METHOD_OPTIONS = [
  { value: 'once', label: '一次性付款' },
  { value: 'installment', label: '分批付款' },
];

export const MAX_INSTALLMENTS = 60;

export function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

// 把总额按批次数均分到分；除不尽的余数放在最后一批，保证各批合计严格等于总额
export function splitEvenly(total, count) {
  const n = Math.max(1, Math.round(Number(count) || 1));
  const value = Math.max(0, roundMoney(total));
  const base = Math.round((value / n) * 100) / 100;
  const amounts = new Array(n).fill(base);
  amounts[n - 1] = roundMoney(value - base * (n - 1));
  return amounts;
}

// 读取项目上的付款信息（兼容接口对象 / 数据库 JSON 文本 / 空值）
export function parsePaymentPlan(record) {
  let raw = record?.paymentPlan;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      raw = JSON.parse(raw);
    } catch {
      raw = null;
    }
  }
  const method = record?.paymentMethod === 'installment' ? 'installment' : 'once';
  if (method !== 'installment') return { method: 'once', mode: null, count: 0, amounts: [] };
  const mode = raw?.mode === 'yearly' ? 'yearly' : raw?.mode === 'custom' ? 'custom' : null;
  const amounts = Array.isArray(raw?.amounts)
    ? raw.amounts
        .map((value) => roundMoney(value))
        .filter((value) => Number.isFinite(value) && value > 0)
    : [];
  const parsedCount = Number(raw?.count);
  const count = Number.isInteger(parsedCount) && parsedCount > 0 ? parsedCount : amounts.length;
  return { method, mode, count, amounts };
}

// 实际生效的分批模式：一次性订阅多年且未手动切换时，默认逐年均分
export function effectivePaymentMode({ method, custom, multiYear }) {
  if (method !== 'installment') return null;
  return multiYear && !custom ? 'yearly' : 'custom';
}

// 根据表单状态生成最终结果；逐年付款的金额由总额与订阅年限自动均分
export function resolvePaymentPlan({ method, custom, count, amounts, multiYear, years, total }) {
  if (method !== 'installment') return { paymentMethod: 'once', paymentPlan: null };
  if (effectivePaymentMode({ method, custom, multiYear }) === 'yearly') {
    const n = Math.max(1, Math.round(Number(years) || 1));
    return {
      paymentMethod: 'installment',
      paymentPlan: { mode: 'yearly', count: n, amounts: splitEvenly(total, n) },
    };
  }
  return {
    paymentMethod: 'installment',
    paymentPlan: {
      mode: 'custom',
      count: Math.round(Number(count) || 0),
      amounts: (amounts || []).map((value) => roundMoney(value)),
    },
  };
}

export function paymentError({ method, custom, count, amounts, multiYear, years, total }) {
  if (method !== 'installment') return '';
  if (effectivePaymentMode({ method, custom, multiYear }) === 'yearly') return '';
  const n = Number(count);
  if (!Number.isInteger(n) || n < 2 || n > MAX_INSTALLMENTS) {
    return `分批付款的批次数需为 2-${MAX_INSTALLMENTS} 的整数`;
  }
  const list = amounts || [];
  if (list.length !== n) return '每批金额需与批次数一致';
  if (
    list.some(
      (raw) =>
        raw === '' || raw == null || !Number.isFinite(Number(raw)) || Number(raw) <= 0
    )
  ) {
    return '请填写每一批的金额，且每批金额必须大于 0';
  }
  const sum = roundMoney(list.reduce((acc, raw) => acc + Number(raw), 0));
  const target = roundMoney(total);
  if (Math.abs(sum - target) > 0.005) {
    return `各批金额合计 ${formatMoney(sum)} 元，需等于成交金额 ${formatMoney(target)} 元`;
  }
  return '';
}
