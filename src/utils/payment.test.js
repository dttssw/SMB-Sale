import test from 'node:test';
import assert from 'node:assert/strict';
import {
  effectivePaymentMode,
  parsePaymentPlan,
  paymentError,
  resolvePaymentPlan,
  splitEvenly,
} from './payment.js';

test('均分金额保留到分，余数放最后一批', () => {
  assert.deepEqual(splitEvenly(1000, 3), [333.33, 333.33, 333.34]);
  assert.deepEqual(splitEvenly(26394, 3), [8798, 8798, 8798]);
  assert.deepEqual(splitEvenly(100, 4), [25, 25, 25, 25]);
});

test('一次性订阅多年的项目选择分批付款，默认逐年均分', () => {
  const base = { method: 'installment', custom: false, multiYear: true };
  assert.equal(effectivePaymentMode(base), 'yearly');
  const result = resolvePaymentPlan({ ...base, count: '', amounts: [], years: 3, total: 26394 });
  assert.equal(result.paymentMethod, 'installment');
  assert.deepEqual(result.paymentPlan, { mode: 'yearly', count: 3, amounts: [8798, 8798, 8798] });
  assert.equal(paymentError({ ...base, count: '', amounts: [], years: 3, total: 26394 }), '');
});

test('非多年项目选择分批付款，需要手动填写批次数与每批金额', () => {
  const base = { method: 'installment', custom: false, multiYear: false };
  assert.equal(effectivePaymentMode(base), 'custom');
  assert.match(
    paymentError({ ...base, count: 2, amounts: ['', ''], total: 1000 }),
    /请填写每一批的金额/
  );
  assert.match(
    paymentError({ ...base, count: 2, amounts: ['600', '600'], total: 1000 }),
    /各批金额合计/
  );
  assert.equal(paymentError({ ...base, count: 2, amounts: ['400', '600'], total: 1000 }), '');
  const result = resolvePaymentPlan({ ...base, count: 2, amounts: ['400', '600'], total: 1000 });
  assert.deepEqual(result.paymentPlan, { mode: 'custom', count: 2, amounts: [400, 600] });
});

test('多年项目也可显式改为手动分批', () => {
  const base = { method: 'installment', custom: true, multiYear: true };
  assert.equal(effectivePaymentMode(base), 'custom');
  assert.equal(paymentError({ ...base, count: 3, amounts: ['1000', '1000', '1000'], total: 3000 }), '');
  const result = resolvePaymentPlan({ ...base, count: 3, amounts: ['1000', '1000', '1000'], years: 3, total: 3000 });
  assert.deepEqual(result.paymentPlan, { mode: 'custom', count: 3, amounts: [1000, 1000, 1000] });
});

test('一次性付款不保存批次明细；兼容历史数据与 JSON 文本', () => {
  assert.deepEqual(resolvePaymentPlan({ method: 'once', multiYear: true, years: 3, total: 3000 }), {
    paymentMethod: 'once',
    paymentPlan: null,
  });
  assert.deepEqual(parsePaymentPlan(null), { method: 'once', mode: null, count: 0, amounts: [] });
  assert.deepEqual(parsePaymentPlan({ paymentMethod: 'once', paymentPlan: {} }), {
    method: 'once',
    mode: null,
    count: 0,
    amounts: [],
  });
  assert.deepEqual(
    parsePaymentPlan({
      paymentMethod: 'installment',
      paymentPlan: JSON.stringify({ mode: 'yearly', count: 3, amounts: [100, 100, 101] }),
    }),
    { method: 'installment', mode: 'yearly', count: 3, amounts: [100, 100, 101] }
  );
});
