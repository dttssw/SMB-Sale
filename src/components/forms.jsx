import { useState } from 'react';
import { termExpiry, termStart, termYearsBetween, todayStr } from '../utils/date.js';
import { formatMoney } from '../utils/format.js';
import {
  basePriceOf,
  discountFromPrice,
  entriesToPayload,
  priceFromDiscount,
  skuEntriesOf,
  skuPriceUnit,
  skuQtyUnit,
  skuSubtotalOf,
  skuTotalOf,
  isOpenEnded,
} from '../utils/sku.js';
import { SKUS, SERVICE_SKU } from '../data/constants.js';
import {
  MAX_INSTALLMENTS,
  PAYMENT_METHOD_OPTIONS,
  effectivePaymentMode,
  parsePaymentPlan,
  paymentError,
  resolvePaymentPlan,
  roundMoney,
  splitEvenly,
} from '../utils/payment.js';
import DatePicker from './DatePicker.jsx';
import Icon from './icons.jsx';

function Field({ label, required, hint, children, full }) {
  return (
    <label className={`field${full ? ' full' : ''}`}>
      <span className="field-label">
        {label}
        {required ? <i>*</i> : null}
      </span>
      {children}
      {hint ? <span className="field-hint">{hint}</span> : null}
    </label>
  );
}

function Actions({ onCancel }) {
  return (
    <div className="form-actions">
      <button type="button" className="btn btn-ghost" onClick={onCancel}>
        取消
      </button>
      <button type="submit" className="btn btn-primary">
        保存
      </button>
    </div>
  );
}

// 一条 SKU 的初始报价：有标准价的按标准价、折扣 100；BE / PE 没有基准价，实际金额留空手动填
function newSkuEntry(sku = '') {
  const base = basePriceOf(sku);
  return {
    sku,
    qty: 1,
    base,
    price: base ?? '',
    discount: base ? 100 : '',
  };
}

const MAX_TERM_YEARS = 50;

function normalizeYears(raw) {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(MAX_TERM_YEARS, n);
}

function SkuEditor({ value, onChange, years = 1 }) {
  const list = value && value.length ? value : [newSkuEntry()];
  const picked = list.filter((entry) => entry.sku);
  const total = skuTotalOf(list, years);
  const update = (index, patch) => onChange(list.map((entry, i) => (i === index ? { ...entry, ...patch } : entry)));
  const add = () => onChange([...list, newSkuEntry()]);
  const remove = (index) => onChange(list.filter((_, i) => i !== index));

  const pickSku = (index, sku) => {
    const entry = newSkuEntry(sku);
    update(index, { sku, price: entry.price, discount: entry.discount, base: entry.base });
  };

  // 折扣与实际金额双向联动：改折扣按标准价算金额，改金额反算折扣。
  // 输入过程中保留用户原始字符串（"0."、"7000." 这类中间态），只在越界时收敛。
  const setDiscount = (index, raw) => {
    const entry = list[index];
    if (raw === '') return update(index, { discount: '' });
    const parsed = Number(raw);
    if (!entry.base || !Number.isFinite(parsed)) return update(index, { discount: raw });
    const discount = Math.min(100, Math.max(0, parsed));
    update(index, {
      discount: discount === parsed ? raw : String(discount),
      price: priceFromDiscount(entry.base, discount),
    });
  };
  const setPrice = (index, raw) => {
    const entry = list[index];
    if (raw === '') return update(index, { price: '', discount: '' });
    const parsed = Number(raw);
    const price = Number.isFinite(parsed) ? Math.max(0, parsed) : null;
    update(index, {
      price: price === null || price === parsed ? raw : String(price),
      discount: entry.base && price !== null ? discountFromPrice(price, entry.base) : '',
    });
  };

  return (
    <div className="sku-editor">
      {list.map((entry, index) => {
        const others = list.filter((item, i) => i !== index && item.sku).map((item) => item.sku);
        return (
          <div className="sku-row" key={index}>
            <div className="sku-row-head">
              <select
                value={entry.sku}
                onChange={(e) => pickSku(index, e.target.value)}
                aria-label={`SKU ${index + 1}`}
              >
                <option value="">{index === 0 ? '请选择 SKU' : '请选择 SKU（可选）'}</option>
                {SKUS.map((s) => (
                  <option key={s} value={s} disabled={others.includes(s)}>
                    {s}
                  </option>
                ))}
              </select>
              <span className="sku-qty-wrap">
                <input
                  type="number"
                  min="1"
                  step="1"
                  className="sku-qty"
                  value={entry.qty ?? 1}
                  onChange={(e) => update(index, { qty: e.target.value })}
                  aria-label={`SKU ${index + 1} 的数量`}
                />
                <span className="sku-qty-unit">{skuQtyUnit(entry.sku)}</span>
              </span>
              {list.length > 1 && (
                <button type="button" className="btn btn-ghost btn-sm sku-remove" onClick={() => remove(index)}>
                  移除
                </button>
              )}
            </div>
            <div className="sku-row-money">
              <span className="sku-mini">
                <span className="sku-mini-label">标准价</span>
                <span className="sku-base-price">
                  {entry.base ? formatMoney(entry.base) : '手动填写'}
                  {entry.base && <span className="sku-unit">{skuPriceUnit(entry.sku)}</span>}
                </span>
              </span>
              <label className="sku-mini">
                <span className="sku-mini-label">折扣</span>
                <span className="sku-input-wrap">
                  <input
                    type="number"
                    min="0"
                    max="100"
                    step="0.01"
                    className="sku-discount"
                    value={entry.discount ?? ''}
                    onChange={(e) => setDiscount(index, e.target.value)}
                    disabled={!entry.base}
                    placeholder={entry.base ? '100' : '—'}
                    aria-label={`SKU ${index + 1} 的折扣`}
                  />
                  <span className="sku-unit">%</span>
                </span>
              </label>
              <label className="sku-mini">
                <span className="sku-mini-label">实际金额</span>
                <span className="sku-input-wrap">
                  <span className="sku-unit">¥</span>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    className="sku-price"
                    value={entry.price ?? ''}
                    onChange={(e) => setPrice(index, e.target.value)}
                    placeholder="0"
                    aria-label={`SKU ${index + 1} 的实际金额`}
                  />
                  <span className="sku-unit">{skuPriceUnit(entry.sku)}</span>
                </span>
              </label>
              <span className="sku-subtotal">
                小计 <b>{formatMoney(skuSubtotalOf(entry, years))}</b>
              </span>
            </div>
          </div>
        );
      })}
      <div className="sku-editor-foot">
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={add}
          disabled={list.length >= SKUS.length}
        >
          <Icon name="plus" />
          添加 SKU
        </button>
        <span className="field-hint">
          已选 {picked.length} 条，第一条为主 SKU；订阅类小计 = 单价 × 人数 × 订阅年限（{normalizeYears(years)} 年）
        </span>
        <span className="sku-total">
          合计 <b>{formatMoney(total)}</b>
        </span>
      </div>
    </div>
  );
}

const skuFieldHint =
  '订阅类 SKU 单价单位为元/人/年，标准价写死在系统里；填折扣自动算实际单价，填实际单价自动反算折扣；小计 = 实际单价 × 人数 × 订阅年限（PS 人天服务按人天、Credits 按份，不乘年限）';

function initialPaymentState(initial, isSigned) {
  const plan = parsePaymentPlan(initial);
  if (!isSigned) return { method: 'once', custom: false, count: 2, amounts: ['', ''] };
  return {
    method: plan.method,
    custom: plan.mode === 'custom',
    count: plan.count >= 2 ? plan.count : 2,
    amounts: plan.amounts.length ? plan.amounts.map(String) : ['', ''],
  };
}

/**
 * 付款方式编辑器：
 * - 一次性付款：不保存批次明细；
 * - 分批付款 + 一次性订阅多年：默认逐年付款，按总额均分（批次数 = 订阅年限），可手动改为自定义分批；
 * - 分批付款 + 其他项目：手动填写批次数与每批金额，各批合计需等于成交金额。
 */
function PaymentEditor({ payment, onChange, total, years, multiYear }) {
  const mode = effectivePaymentMode({ method: payment.method, custom: payment.custom, multiYear });
  const term = Math.max(1, Math.round(Number(years) || 1));
  const yearlyAmounts = splitEvenly(total, term);
  const customAmounts = payment.amounts || [];
  const customSum = roundMoney(customAmounts.reduce((sum, raw) => sum + (Number(raw) || 0), 0));

  const selectMethod = (method) => {
    if (method === 'once') return onChange({ ...payment, method: 'once' });
    onChange({ ...payment, method: 'installment', custom: false, count: 2, amounts: ['', ''] });
  };
  const setCount = (raw) => {
    if (raw === '') return onChange({ ...payment, count: raw });
    const n = Math.round(Number(raw));
    const valid = Number.isInteger(n) && n >= 2 && n <= MAX_INSTALLMENTS;
    const amounts = valid
      ? Array.from({ length: n }, (_, index) => payment.amounts[index] ?? '')
      : payment.amounts;
    onChange({ ...payment, count: raw, amounts });
  };
  const setAmount = (index, raw) =>
    onChange({ ...payment, amounts: payment.amounts.map((value, i) => (i === index ? raw : value)) });
  const fillEvenly = () => {
    const n = Math.max(2, Math.min(MAX_INSTALLMENTS, Math.round(Number(payment.count) || 2)));
    onChange({ ...payment, count: n, amounts: splitEvenly(total, n).map(String) });
  };
  const switchToCustom = () =>
    onChange({
      ...payment,
      custom: true,
      count: Math.min(MAX_INSTALLMENTS, Math.max(2, term)),
      amounts: splitEvenly(total, term).map(String),
    });

  return (
    <>
      <Field
        label="付款方式"
        required
        full
        hint="一次性付款或分批付款；一次性订阅多年的项目选择分批付款时，默认按年自动均分"
      >
        <select value={payment.method} onChange={(e) => selectMethod(e.target.value)} aria-label="付款方式">
          {PAYMENT_METHOD_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </Field>

      {payment.method === 'installment' && (
        <div className="payment-editor">
          {mode === 'yearly' ? (
            <>
              <div className="payment-plan-head">
                <span className="payment-plan-note">
                  检测到一次性订阅 {term} 年，已按逐年付款自动均分（每年 {formatMoney(yearlyAmounts[0])}
                  {yearlyAmounts[0] !== yearlyAmounts[yearlyAmounts.length - 1]
                    ? '，末批补齐分差'
                    : ''}
                  ）
                </span>
                <button type="button" className="btn btn-ghost btn-sm" onClick={switchToCustom}>
                  改为手动分批
                </button>
              </div>
              <div className="payment-batches">
                {yearlyAmounts.map((amount, index) => (
                  <span className="payment-batch" key={index}>
                    <span className="payment-batch-label">第 {index + 1} 年</span>
                    <b>{formatMoney(amount)}</b>
                  </span>
                ))}
              </div>
            </>
          ) : (
            <>
              <div className="payment-plan-head">
                <label className="payment-count">
                  <span>分几批</span>
                  <input
                    type="number"
                    min="2"
                    max={MAX_INSTALLMENTS}
                    step="1"
                    value={payment.count}
                    onChange={(e) => setCount(e.target.value)}
                    aria-label="分批次数"
                  />
                  <span className="sku-unit">批</span>
                </label>
                <button type="button" className="btn btn-ghost btn-sm" onClick={fillEvenly}>
                  按总额均分
                </button>
                {multiYear && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => onChange({ ...payment, custom: false })}
                  >
                    恢复逐年均分
                  </button>
                )}
                <span className="payment-sum">
                  各批合计 <b>{formatMoney(customSum)}</b>
                  <span className="sku-unit"> / 成交金额 {formatMoney(total)}</span>
                </span>
              </div>
              <div className="payment-batches">
                {customAmounts.map((raw, index) => (
                  <label className="payment-batch-input" key={index}>
                    <span className="payment-batch-label">第 {index + 1} 批</span>
                    <span className="sku-input-wrap">
                      <span className="sku-unit">¥</span>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={raw}
                        onChange={(e) => setAmount(index, e.target.value)}
                        placeholder="0"
                        aria-label={`第 ${index + 1} 批金额`}
                      />
                    </span>
                  </label>
                ))}
              </div>
              <p className="field-hint">各批金额合计需等于成交金额 {formatMoney(total)} 元；批次数可填 2-{MAX_INSTALLMENTS}</p>
            </>
          )}
        </div>
      )}
    </>
  );
}

export function ProjectForm({
  initial,
  customers,
  partners,
  onCreateCustomer,
  onSave,
  onCancel,
  defaultCategory = 'new',
  renewMode = false,
  lockCustomer = false,
}) {
  const isSigned = initial?.status === 'won';
  // 新建项目默认带上第一条 SKU（专业版，标准价已预填）；编辑时按已有明细回填
  const initialSkus = initial ? skuEntriesOf(initial) : [];
  const initialStart = initial?.startDate || todayStr();
  const initialExpiry =
    initial?.expiryDate && initial?.startDate ? initial.expiryDate : termExpiry(initialStart, 1);
  const [form, setForm] = useState({
    id: initial?.id || null,
    name: initial?.name || '',
    customerId: initial?.customerId || '',
    partnerId: initial?.partnerId || '',
    category: initial?.category || defaultCategory,
    contact: initial?.contact || '',
    expectedAmount: initial?.expectedAmount ?? 0,
    skus: initialSkus.length ? initialSkus : [newSkuEntry(SKUS[0])],
    lastFollowUp: initial?.lastFollowUp || todayStr(),
    contractAmount: initial?.contractAmount ?? initial?.expectedAmount ?? 0,
    startDate: initialStart,
    expiryDate: initialExpiry,
    termYears:
      initial?.startDate && initial?.expiryDate ? termYearsBetween(initial.startDate, initial.expiryDate) : 1,
  });
  const [newCustomer, setNewCustomer] = useState(false);
  const [newCustomerName, setNewCustomerName] = useState('');
  const [newCustomerContact, setNewCustomerContact] = useState('');
  const [error, setError] = useState('');
  const [payment, setPayment] = useState(() => initialPaymentState(initial, isSigned));
  const set = (key) => (e) => setForm({ ...form, [key]: e.target.value });
  // 只选了 PS 人天服务 = 一次性交付的服务项目，不填订阅开始 / 到期
  const pickedSkus = form.skus.map((entry) => entry.sku).filter(Boolean);
  const serviceOnly = pickedSkus.length > 0 && pickedSkus.every((sku) => sku === SERVICE_SKU);
  const openEnded = isOpenEnded({ skus: pickedSkus });
  const years = normalizeYears(form.termYears);
  // 金额不手填：按各条 SKU 的实际单价 × 数量 × 订阅年限自动汇总
  const total = skuTotalOf(form.skus, years);
  // 一次性订阅多年：分批付款默认逐年均分
  const multiYear = isSigned && !serviceOnly && !openEnded && years > 1;

  const onStartDateChange = (value) =>
    setForm((prev) => ({
      ...prev,
      startDate: value,
      expiryDate: openEnded ? null : termExpiry(value, normalizeYears(prev.termYears)),
    }));
  const onTermChange = (raw) => {
    const nextYears = normalizeYears(raw);
    setForm((prev) => ({
      ...prev,
      termYears: raw,
      expiryDate: openEnded ? null : termExpiry(prev.startDate, nextYears),
    }));
  };
  const onExpiryDateChange = (value) =>
    setForm((prev) => ({
      ...prev,
      expiryDate: value,
      // 手动改到期时间：以开始时间为准反推年限；没有开始时间时按当前年限反推开始时间
      startDate: prev.startDate || termStart(value, normalizeYears(prev.termYears)),
      termYears: prev.startDate ? termYearsBetween(prev.startDate, value) : prev.termYears,
    }));

  const submit = async (e) => {
    e.preventDefault();
    const { skus, skuQty, skuPrice, skuDiscount } = entriesToPayload(form.skus);
    if (!form.name.trim()) return setError('请填写项目名称');
    if (!skus.length) return setError('请选择 SKU');
    if (total <= 0) return setError('请填写每条 SKU 的实际金额');
    if (isSigned) {
      if (!serviceOnly) {
        if (!form.startDate) return setError('请选择订阅开始时间');
        if (!openEnded) {
          const term = Number(form.termYears);
          if (!Number.isInteger(term) || term < 1 || term > MAX_TERM_YEARS) {
            return setError(`订阅年限请填写 1-${MAX_TERM_YEARS} 的整数`);
          }
          if (!form.expiryDate) return setError('请选择订阅到期时间');
          if (form.startDate > form.expiryDate) return setError('订阅开始时间不能晚于到期时间');
        }
      }
      const payErr = paymentError({ ...payment, multiYear, years, total });
      if (payErr) return setError(payErr);
    }

    const payPayload = isSigned
      ? resolvePaymentPlan({
          method: payment.method,
          custom: payment.custom,
          count: payment.count,
          amounts: payment.amounts,
          multiYear,
          years,
          total,
        })
      : { paymentMethod: 'once', paymentPlan: null };

    let customerId = form.customerId;
    try {
      if (newCustomer) {
        if (!newCustomerName.trim()) return setError('请填写新客户名称');
        const customer = await onCreateCustomer({
          name: newCustomerName.trim(),
          contact: newCustomerContact.trim(),
        });
        customerId = customer.id;
      }
      if (!customerId) return setError('请选择最终客户');
      await onSave({
        ...form,
        name: form.name.trim(),
        customerId,
        partnerId: form.partnerId || null,
        skus,
        skuQty,
        skuPrice,
        skuDiscount,
        expectedAmount: total,
        contractAmount: isSigned ? total : null,
        startDate: isSigned && !serviceOnly ? form.startDate : null,
        expiryDate: isSigned ? ((serviceOnly || openEnded) ? null : form.expiryDate) : form.expiryDate || null,
        category: isSigned ? form.category || null : form.category,
        paymentMethod: payPayload.paymentMethod,
        paymentPlan: payPayload.paymentPlan,
      });
    } catch (err) {
      setError(err.message);
    }
  };

  return (
    <form className="form" onSubmit={submit}>
      <Field
        label={renewMode ? '续约项目名称' : '项目名称'}
        required
        full
        hint="项目是一次新签或续约商机；项目名称可随时修改"
      >
        <input value={form.name} onChange={set('name')} placeholder="如：云启科技 · 旗舰版升级" />
      </Field>

      {lockCustomer ? (
        <Field label="最终客户" required full hint="续约项目继承原已签项目的最终客户">
          <input value={initial?.customerName || customers.find((c) => c.id === form.customerId)?.name || ''} disabled />
        </Field>
      ) : (
        <Field label="最终客户" required full hint="一个项目必须且只能选择一个最终客户">
          <select
            value={newCustomer ? '__new__' : form.customerId}
            onChange={(e) => {
              if (e.target.value === '__new__') {
                setNewCustomer(true);
                setForm({ ...form, customerId: '' });
              } else {
                setNewCustomer(false);
                setForm({ ...form, customerId: e.target.value });
              }
            }}
          >
            <option value="">请选择客户</option>
            {customers.map((customer) => (
              <option key={customer.id} value={customer.id}>
                {customer.name}
              </option>
            ))}
            <option value="__new__">＋ 新建客户</option>
          </select>
        </Field>
      )}

      {newCustomer && !lockCustomer && (
        <>
          <Field label="新客户名称" required>
            <input
              value={newCustomerName}
              onChange={(e) => setNewCustomerName(e.target.value)}
              placeholder="如：杭州云启科技有限公司"
            />
          </Field>
          <Field label="客户联系人">
            <input
              value={newCustomerContact}
              onChange={(e) => setNewCustomerContact(e.target.value)}
              placeholder="如：张经理"
            />
          </Field>
        </>
      )}

      <Field label="合作伙伴">
        <select value={form.partnerId} onChange={set('partnerId')}>
          <option value="">不关联合作伙伴</option>
          {partners.map((partner) => (
            <option key={partner.id} value={partner.id}>
              {partner.name}
            </option>
          ))}
        </select>
      </Field>

      {!renewMode && (
        <Field label="项目类型" required hint="New 与 Renew 只描述项目类型，不代表客户状态">
          <select value={form.category || 'new'} onChange={set('category')} disabled={isSigned && !form.category}>
            <option value="new">New · 新签</option>
            <option value="renew">Renew · 续约</option>
          </select>
        </Field>
      )}

      <Field label="项目联系人">
        <input value={form.contact} onChange={set('contact')} placeholder="如：李总" />
      </Field>

      {isSigned && !serviceOnly && (
        <>
          <Field label="订阅开始时间" required>
            <DatePicker value={form.startDate} onChange={onStartDateChange} clearable={false} />
          </Field>
          {!openEnded && (
            <>
              <Field label="订阅年限" required hint="默认 1 年；一次性订阅多年可直接改年限或到期时间">
                <span className="term-input">
                  <input
                    type="number"
                    min="1"
                    max={MAX_TERM_YEARS}
                    step="1"
                    value={form.termYears}
                    onChange={(e) => onTermChange(e.target.value)}
                    aria-label="订阅年限"
                  />
                  <span className="sku-unit">年</span>
                </span>
              </Field>
              <Field label="订阅到期时间" required hint={`按开始时间 + ${years} 年 − 1 天自动计算，也可手动改`}>
                <DatePicker value={form.expiryDate} onChange={onExpiryDateChange} clearable={false} />
              </Field>
            </>
          )}
        </>
      )}
      {isSigned && openEnded && (
        <div className="form-note">
          TokenLab Credits 只记录订阅开始时间，不限定订阅结束时间，也不会进入续约提醒。
        </div>
      )}
      {isSigned && serviceOnly && (
        <div className="form-note">
          PS 人天服务是一次性交付的项目，不设订阅开始与到期时间，也不会进入续约提醒。
        </div>
      )}

      <Field label="SKU" required full hint={skuFieldHint}>
        <SkuEditor value={form.skus} onChange={(skus) => setForm({ ...form, skus })} years={isSigned ? years : 1} />
      </Field>

      <Field
        label={isSigned ? '成交金额（元）' : '预计金额（元）'}
        required
        hint={
          isSigned && !serviceOnly && !openEnded
            ? `按各条 SKU 的实际单价 × 数量 × 订阅年限（${years} 年）自动汇总，不需要手填`
            : '按各条 SKU 的实际金额 × 数量自动汇总，不需要手填'
        }
      >
        <input className="amount-readonly" value={formatMoney(total)} readOnly tabIndex={-1} />
      </Field>

      {isSigned && (
        <PaymentEditor
          payment={payment}
          onChange={setPayment}
          total={total}
          years={years}
          multiYear={multiYear}
        />
      )}

      {!isSigned && (
        <Field label="上次跟进日期">
          <DatePicker value={form.lastFollowUp} onChange={(v) => setForm((f) => ({ ...f, lastFollowUp: v }))} />
        </Field>
      )}

      {error && <div className="form-error">{error}</div>}
      <Actions onCancel={onCancel} />
    </form>
  );
}

export function WinProjectForm({ project, onSave, onCancel }) {
  const initialStart = project.startDate || todayStr();
  const initialExpiry =
    project.expiryDate && project.startDate ? project.expiryDate : termExpiry(initialStart, 1);
  const [form, setForm] = useState({
    startDate: initialStart,
    expiryDate: initialExpiry,
    termYears:
      project.startDate && project.expiryDate ? termYearsBetween(project.startDate, project.expiryDate) : 1,
    skus: skuEntriesOf(project),
  });
  const [error, setError] = useState('');
  const [payment, setPayment] = useState({ method: 'once', custom: false, count: 2, amounts: ['', ''] });
  const pickedSkus = form.skus.map((entry) => entry.sku).filter(Boolean);
  const serviceOnly = pickedSkus.length > 0 && pickedSkus.every((sku) => sku === SERVICE_SKU);
  const openEnded = isOpenEnded({ skus: pickedSkus });
  const years = normalizeYears(form.termYears);
  const total = skuTotalOf(form.skus, years);
  const multiYear = !serviceOnly && !openEnded && years > 1;
  const onStartDateChange = (value) =>
    setForm((prev) => ({
      ...prev,
      startDate: value,
      expiryDate: openEnded ? null : termExpiry(value, normalizeYears(prev.termYears)),
    }));
  const onTermChange = (raw) => {
    const nextYears = normalizeYears(raw);
    setForm((prev) => ({
      ...prev,
      termYears: raw,
      expiryDate: openEnded ? null : termExpiry(prev.startDate, nextYears),
    }));
  };
  const onExpiryDateChange = (value) =>
    setForm((prev) => ({
      ...prev,
      expiryDate: value,
      startDate: prev.startDate || termStart(value, normalizeYears(prev.termYears)),
      termYears: prev.startDate ? termYearsBetween(prev.startDate, value) : prev.termYears,
    }));

  const submit = (e) => {
    e.preventDefault();
    const { skus, skuQty, skuPrice, skuDiscount } = entriesToPayload(form.skus);
    if (!skus.length) return setError('请选择 SKU');
    if (total <= 0) return setError('请填写每条 SKU 的实际金额');
    if (!serviceOnly) {
      if (!form.startDate) return setError('请选择订阅开始时间');
      if (!openEnded) {
        const term = Number(form.termYears);
        if (!Number.isInteger(term) || term < 1 || term > MAX_TERM_YEARS) {
          return setError(`订阅年限请填写 1-${MAX_TERM_YEARS} 的整数`);
        }
        if (!form.expiryDate) return setError('请选择订阅到期时间');
        if (form.startDate > form.expiryDate) return setError('订阅开始时间不能晚于到期时间');
      }
    }
    const payErr = paymentError({ ...payment, multiYear, years, total });
    if (payErr) return setError(payErr);
    const payPayload = resolvePaymentPlan({
      method: payment.method,
      custom: payment.custom,
      count: payment.count,
      amounts: payment.amounts,
      multiYear,
      years,
      total,
    });
    onSave({
      contractAmount: total,
      expectedAmount: total,
      startDate: serviceOnly ? null : form.startDate,
      expiryDate: (serviceOnly || openEnded) ? null : form.expiryDate,
      skus,
      skuQty,
      skuPrice,
      skuDiscount,
      paymentMethod: payPayload.paymentMethod,
      paymentPlan: payPayload.paymentPlan,
    });
  };

  return (
    <form className="form" onSubmit={submit}>
      <div className="form-note">
        项目赢单后会进入「已签项目」，同时生成一笔成交记录。原项目记录不会删除。
      </div>
      {!serviceOnly && (
        <>
          <Field label="订阅开始时间" required>
            <DatePicker value={form.startDate} onChange={onStartDateChange} clearable={false} />
          </Field>
          {!openEnded && (
            <>
              <Field label="订阅年限" required hint="默认 1 年；一次性订阅多年可直接改年限或到期时间">
                <span className="term-input">
                  <input
                    type="number"
                    min="1"
                    max={MAX_TERM_YEARS}
                    step="1"
                    value={form.termYears}
                    onChange={(e) => onTermChange(e.target.value)}
                    aria-label="订阅年限"
                  />
                  <span className="sku-unit">年</span>
                </span>
              </Field>
              <Field label="订阅到期时间" required hint={`按开始时间 + ${years} 年 − 1 天自动计算，也可手动改`}>
                <DatePicker value={form.expiryDate} onChange={onExpiryDateChange} clearable={false} />
              </Field>
            </>
          )}
        </>
      )}
      {serviceOnly ? (
        <div className="form-note">
          PS 人天服务按人天一次性交付，没有订阅期限：赢单后只保存成交金额，不进入续约提醒。
        </div>
      ) : openEnded ? (
        <div className="form-note">
          TokenLab Credits 只记录订阅开始时间，不限定订阅结束时间，也不会进入续约提醒。
        </div>
      ) : null}
      <Field label="SKU" required full hint={skuFieldHint}>
        <SkuEditor value={form.skus} onChange={(skus) => setForm({ ...form, skus })} years={serviceOnly ? 1 : years} />
      </Field>
      <Field
        label="成交金额（元）"
        required
        full
        hint={
          serviceOnly || openEnded
            ? '按各条 SKU 的实际金额 × 数量自动汇总，不需要手填'
            : `按各条 SKU 的实际单价 × 数量 × 订阅年限（${years} 年）自动汇总，不需要手填`
        }
      >
        <input className="amount-readonly" value={formatMoney(total)} readOnly tabIndex={-1} />
      </Field>
      <PaymentEditor
        payment={payment}
        onChange={setPayment}
        total={total}
        years={years}
        multiYear={multiYear}
      />
      {error && <div className="form-error">{error}</div>}
      <Actions onCancel={onCancel} />
    </form>
  );
}

export function CustomerForm({ initial, onSave, onCancel }) {
  const [form, setForm] = useState({ id: initial?.id || null, name: initial?.name || '', contact: initial?.contact || '' });
  const [error, setError] = useState('');
  const set = (key) => (e) => setForm({ ...form, [key]: e.target.value });
  const submit = (e) => {
    e.preventDefault();
    if (!form.name.trim()) return setError('请填写客户名称');
    onSave({ ...form, name: form.name.trim(), contact: form.contact.trim() });
  };
  return (
    <form className="form" onSubmit={submit}>
      <Field label="客户名称" required full hint="客户名唯一，同一家公司只保留一份主档">
        <input value={form.name} onChange={set('name')} placeholder="如：杭州云启科技有限公司" />
      </Field>
      <Field label="默认联系人" full>
        <input value={form.contact} onChange={set('contact')} placeholder="如：张经理" />
      </Field>
      {error && <div className="form-error">{error}</div>}
      <Actions onCancel={onCancel} />
    </form>
  );
}

export function PartnerForm({ initial, onSave, onCancel }) {
  const [form, setForm] = useState({ id: initial?.id || null, name: initial?.name || '' });
  const [error, setError] = useState('');
  const set = (key) => (e) => setForm({ ...form, [key]: e.target.value });
  const submit = (e) => {
    e.preventDefault();
    if (!form.name.trim()) return setError('请填写合作伙伴名称');
    onSave({ ...form, name: form.name.trim() });
  };
  return (
    <form className="form" onSubmit={submit}>
      <Field
        label="合作伙伴名称"
        required
        full
        hint="联系人可逐条写在详情页的备注时间线里；项目可在项目表单中选择该合作伙伴"
      >
        <input value={form.name} onChange={set('name')} placeholder="如：某某渠道商 / 代理商" />
      </Field>
      {error && <div className="form-error">{error}</div>}
      <Actions onCancel={onCancel} />
    </form>
  );
}

export function DealForm({ projects, initial, onSave, onCancel }) {
  const signed = projects.filter((p) => p.status === 'won');
  const [form, setForm] = useState({
    projectId: initial?.projectId || signed[0]?.id || '',
    amount: initial?.amount ?? signed[0]?.contractAmount ?? 0,
    date: initial?.date || todayStr(),
  });
  const [error, setError] = useState('');
  const set = (key) => (e) => setForm({ ...form, [key]: e.target.value });
  const submit = (e) => {
    e.preventDefault();
    if (!form.projectId) return setError('请选择已签项目');
    if (Number(form.amount) <= 0) return setError('请填写成交金额');
    onSave({ ...form, amount: Number(form.amount) });
  };
  const selected = signed.find((p) => p.id === form.projectId);
  return (
    <form className="form" onSubmit={submit}>
      <Field label="已签项目" required full>
        <select value={form.projectId} onChange={set('projectId')}>
          <option value="">请选择已签项目</option>
          {signed.map((project) => (
            <option key={project.id} value={project.id}>
              {project.customerName} · {project.name}
            </option>
          ))}
        </select>
      </Field>
      {selected && (
        <div className="form-note">
          最终客户：{selected.customerName} · 类型：{selected.category === 'renew' ? '续约' : '新签'}
        </div>
      )}
      <Field label="成交金额（元）" required>
        <input type="number" min="0" step="any" value={form.amount} onChange={set('amount')} />
      </Field>
      <Field label="签约日期" required>
        <DatePicker value={form.date} onChange={(v) => setForm((f) => ({ ...f, date: v }))} clearable={false} />
      </Field>
      {error && <div className="form-error">{error}</div>}
      <Actions onCancel={onCancel} />
    </form>
  );
}
