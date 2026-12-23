import express from 'express';
import cors from 'cors';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import multer from 'multer';
import { db, toUtf8, normalizeCustomerName } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3001);
const DIST_DIR = path.join(__dirname, '..', 'dist');
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const RENEW_WINDOW_DAYS = 60;
const ACTIVE = 'active';
const WATCHING = 'watching';
const WON = 'won';
const LOST = 'lost';
const STATUSES = [ACTIVE, WATCHING, WON, LOST];
const CATEGORY = ['new', 'renew'];
const PAYMENT_METHODS = ['once', 'installment'];
const MAX_INSTALLMENTS = 60;
const SERVICE_SKU = 'PS人天服务';
const TOKENLAB_SKU = 'TokenLab Credits';
const NO_EXPIRY_SKUS = new Set([SERVICE_SKU, TOKENLAB_SKU]);
// 不按「人 × 年」计价的 SKU：PS 人天服务按人天，TokenLab Credits / Duo Credit 按份一次性购买
const NON_ANNUAL_SKUS = new Set([SERVICE_SKU, TOKENLAB_SKU, 'Duo Credit']);
const MAX_TERM_YEARS = 50;

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const MAX_UPLOAD_SIZE = 100 * 1024 * 1024;
const BLOCKED_EXT = new Set([
  '.exe', '.bat', '.cmd', '.com', '.scr', '.msi', '.apk', '.jar',
  '.sh', '.bash', '.ps1', '.vbs', '.js', '.mjs', '.cjs', '.ts',
]);

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) =>
    cb(null, `${Date.now()}-${crypto.randomUUID()}${path.extname(file.originalname).toLowerCase()}`),
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_UPLOAD_SIZE },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (BLOCKED_EXT.has(ext)) return cb(new Error(`不支持上传该类型文件：${ext || '未知'}`));
    cb(null, true);
  },
});

const uid = () => Date.now().toString(36) + crypto.randomUUID().replace(/-/g, '').slice(0, 8);
const trim = (value) => String(value ?? '').trim();
const pad2 = (n) => String(n).padStart(2, '0');
const num = (value, fallback = 0) => {
  if (value === '' || value == null) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function parseSkus(value) {
  if (Array.isArray(value)) return [...new Set(value.map(trim).filter(Boolean))];
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return [...new Set(parsed.map(trim).filter(Boolean))];
      if (typeof parsed === 'string') return [parsed.trim()].filter(Boolean);
    } catch {
      return [value.trim()].filter(Boolean);
    }
  }
  return [];
}

// PS 人天服务是一次性交付，不产生订阅开始 / 到期；只有全部 SKU 都是它时才按服务项目处理
function isServiceOnly(skus) {
  return skus.length > 0 && skus.every((sku) => sku === SERVICE_SKU);
}

// TokenLab Credits（可混 PS）只保存开始时间；混入普通订阅 SKU 时仍需到期时间。
function isOpenEnded(skus) {
  return skus.includes(TOKENLAB_SKU) && skus.every((sku) => NO_EXPIRY_SKUS.has(sku));
}

// 每条 SKU 的数量：入参可能是对象，也可能是 JSON 文本；只保留当前项目里存在的 SKU，缺省按 1 计
function parseSkuQty(value, skus) {
  let map = {};
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    map = value;
  } else if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) map = parsed;
    } catch {
      map = {};
    }
  }
  const out = {};
  for (const sku of skus) {
    const qty = Number(map[sku]);
    out[sku] = Number.isFinite(qty) && qty > 0 ? Math.max(1, Math.round(qty)) : 1;
  }
  return out;
}

// 每条 SKU 的数值型字段（实际单价 / 折扣）：入参可能是对象或 JSON 文本，
// 只保留当前项目里存在的 SKU；空值不进 map，表示这条还没报价。
function parseSkuMap(value, skus, normalize) {
  let map = {};
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    map = value;
  } else if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) map = parsed;
    } catch {
      map = {};
    }
  }
  const out = {};
  for (const sku of skus) {
    const normalized = normalize(map[sku]);
    if (normalized !== undefined) out[sku] = normalized;
  }
  return out;
}

function parseSkuPrice(value, skus) {
  return parseSkuMap(value, skus, (raw) => {
    if (raw === '' || raw == null) return undefined;
    const price = Number(raw);
    return Number.isFinite(price) && price >= 0 ? Math.round(price * 100) / 100 : undefined;
  });
}

function parseSkuDiscount(value, skus) {
  return parseSkuMap(value, skus, (raw) => {
    if (raw === '' || raw == null) return undefined;
    const discount = Number(raw);
    return Number.isFinite(discount) && discount >= 0 && discount <= 100
      ? Math.round(discount * 100) / 100
      : undefined;
  });
}

// 由订阅起止日期反推订阅年限（整数年，默认 1）；与前端 termYearsBetween 用同一套规则
function termExpiryOf(startDate, years) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(startDate || '');
  if (!m) return '';
  const next = new Date(Number(m[1]) + years, Number(m[2]) - 1, Number(m[3]) - 1);
  return `${next.getFullYear()}-${pad2(next.getMonth() + 1)}-${pad2(next.getDate())}`;
}

function termYearsFromDates(startDate, expiryDate) {
  if (!startDate || !expiryDate) return 1;
  for (let n = 1; n <= MAX_TERM_YEARS; n += 1) {
    if (termExpiryOf(startDate, n) === expiryDate) return n;
  }
  const m1 = /^(\d{4})-(\d{2})-(\d{2})$/.exec(startDate);
  const m2 = /^(\d{4})-(\d{2})-(\d{2})$/.exec(expiryDate);
  if (!m1 || !m2) return 1;
  const a = new Date(Number(m1[1]), Number(m1[2]) - 1, Number(m1[3]));
  const b = new Date(Number(m2[1]), Number(m2[2]) - 1, Number(m2[3]));
  const days = Math.round((b - a) / 86400000) + 1;
  if (!Number.isFinite(days) || days <= 0) return 1;
  return Math.min(MAX_TERM_YEARS, Math.max(1, Math.round(days / 365.2425)));
}

// 项目金额 = Σ 每条 SKU 的小计；订阅类 SKU 小计 = 实际单价（元/人/年）× 数量 × 订阅年限，
// 一次性 SKU（PS 人天服务 / Credits）× 数量；只要有一条没报价就返回 null，交回调用方兜底
function skuAmountTotal(skus, skuQty, skuPrice, years = 1) {
  if (!skus.length) return null;
  const term = Math.max(1, Math.round(Number(years) || 1));
  let total = 0;
  for (const sku of skus) {
    const price = skuPrice[sku];
    if (price == null) return null;
    const factor = NON_ANNUAL_SKUS.has(sku) ? 1 : term;
    total += price * (skuQty[sku] || 1) * factor;
  }
  return Math.round(total * 100) / 100;
}

function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

// 把总额按批次数均分到分；除不尽的余数放最后一批，保证各批合计严格等于总额
function splitEvenly(total, count) {
  const n = Math.max(1, Math.round(Number(count) || 1));
  const value = Math.max(0, roundMoney(total));
  const base = Math.round((value / n) * 100) / 100;
  const amounts = new Array(n).fill(base);
  amounts[n - 1] = roundMoney(value - base * (n - 1));
  return amounts;
}

function parsePaymentPlanRaw(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      return {};
    }
  }
  return {};
}

// 输出给前端时把 paymentPlan 统一成对象；非分批付款一律归一成一次性付款
function withPayment(row) {
  if (!row) return row;
  const raw = parsePaymentPlanRaw(row.paymentPlan);
  const method = row.paymentMethod === 'installment' ? 'installment' : 'once';
  if (method !== 'installment') {
    return { ...row, paymentMethod: 'once', paymentPlan: { mode: null, count: 0, amounts: [] } };
  }
  const amounts = Array.isArray(raw.amounts)
    ? raw.amounts.map((v) => roundMoney(v)).filter((v) => Number.isFinite(v) && v > 0)
    : [];
  const parsedCount = Number(raw.count);
  return {
    ...row,
    paymentMethod: 'installment',
    paymentPlan: {
      mode: raw.mode === 'yearly' ? 'yearly' : 'custom',
      count: Number.isInteger(parsedCount) && parsedCount > 0 ? parsedCount : amounts.length,
      amounts,
    },
  };
}

/**
 * 校验并归一付款方式与分批明细。
 * - 一次性付款：paymentPlan 清空为 {}；
 * - 一次性订阅多年的已签项目选分批付款：默认逐年均分（未显式指定 custom 时由总额 + 年限自动计算）；
 * - 其他分批付款：手动填批次数与每批金额，各批合计需等于成交金额（未赢单时为预计金额）。
 */
function resolvePayment({ method, plan, total, status, termYears, multiYear }) {
  const rawMethod = trim(method) || 'once';
  if (!PAYMENT_METHODS.includes(rawMethod)) throw httpError(400, '付款方式只能是一次性付款或分批付款');
  if (rawMethod === 'once') return { paymentMethod: 'once', paymentPlan: {} };
  const totalLabel = status === WON ? '成交金额' : '预计金额';
  const raw = parsePaymentPlanRaw(plan);
  const mode = multiYear && raw.mode !== 'custom' ? 'yearly' : 'custom';
  if (mode === 'yearly') {
    const count = Math.max(1, Math.round(Number(termYears) || 1));
    return {
      paymentMethod: 'installment',
      paymentPlan: { mode: 'yearly', count, amounts: splitEvenly(total, count) },
    };
  }
  const count = Number(raw.count);
  if (!Number.isInteger(count) || count < 2 || count > MAX_INSTALLMENTS) {
    throw httpError(400, `分批付款的批次数需为 2-${MAX_INSTALLMENTS} 的整数`);
  }
  const rawAmounts = Array.isArray(raw.amounts) ? raw.amounts : [];
  if (rawAmounts.length !== count) throw httpError(400, '每批金额需与批次数一致');
  const amounts = rawAmounts.map((value) => roundMoney(value));
  if (amounts.some((value) => !Number.isFinite(value) || value <= 0)) {
    throw httpError(400, '每一批的金额必须大于 0');
  }
  const sum = roundMoney(amounts.reduce((acc, value) => acc + value, 0));
  if (Math.abs(sum - roundMoney(total)) > 0.005) {
    throw httpError(400, `各批金额合计必须等于${totalLabel}`);
  }
  return { paymentMethod: 'installment', paymentPlan: { mode: 'custom', count, amounts } };
}

function withSkus(row) {
  if (!row) return row;
  const skus = parseSkus(row.skus);
  return withPayment({
    ...row,
    skus,
    skuQty: parseSkuQty(row.skuQty, skus),
    skuPrice: parseSkuPrice(row.skuPrice, skus),
    skuDiscount: parseSkuDiscount(row.skuDiscount, skus),
  });
}

function dateKey(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function localToday() {
  return dateKey(new Date());
}
function localDateOfDb(createdAt) {
  return new Date(String(createdAt).replace(' ', 'T') + 'Z');
}
function daysUntil(dateStr) {
  if (!dateStr) return null;
  const [y, m, d] = String(dateStr).split('-').map(Number);
  if (!y || !m || !d) return null;
  const target = new Date(y, m - 1, d);
  const now = new Date();
  return Math.round((target - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
}

const PROJECT_SELECT = `
  SELECT
    p.id, p.name, p.customerId, p.partnerId, p.category, p.status, p.contact,
    p.expectedAmount, p.contractAmount, p.skus, p.skuQty, p.skuPrice, p.skuDiscount,
    p.paymentMethod, p.paymentPlan,
    p.lastFollowUp, p.startDate, p.expiryDate,
    p.sourceProjectId, p.lostAt, p.watchedAt, p.createdAt, p.closedAt,
    c.name AS customerName,
    c.contact AS customerContact,
    pa.name AS partnerName,
    sp.name AS sourceProjectName
  FROM projects p
  JOIN customers c ON c.id = p.customerId
  LEFT JOIN partners pa ON pa.id = p.partnerId
  LEFT JOIN projects sp ON sp.id = p.sourceProjectId
`;

function projectById(id) {
  return db.prepare(`${PROJECT_SELECT} WHERE p.id = ?`).get(id);
}

function customerById(id) {
  return db.prepare(`SELECT * FROM customers WHERE id = ?`).get(id);
}

function ensureCustomerExists(id) {
  const customer = id ? customerById(id) : null;
  if (!customer) throw httpError(400, '最终客户不存在，请选择有效客户');
  return customer;
}

function ensurePartnerExists(id) {
  if (!id) return null;
  const partner = db.prepare(`SELECT * FROM partners WHERE id = ?`).get(id);
  if (!partner) throw httpError(400, '合作伙伴不存在，请重新选择');
  return partner;
}

function validateProjectPayload(input, existing = null) {
  const customerId = trim(input.customerId ?? existing?.customerId);
  ensureCustomerExists(customerId);
  const partnerId = trim(input.partnerId ?? existing?.partnerId);
  ensurePartnerExists(partnerId);

  const categoryRaw = input.category !== undefined ? input.category : existing?.category;
  const category = categoryRaw == null || categoryRaw === '' ? null : trim(categoryRaw);
  if (category !== null && !CATEGORY.includes(category)) throw httpError(400, '项目类型只能是 new 或 renew');

  const status = trim(input.status ?? existing?.status ?? ACTIVE);
  if (!STATUSES.includes(status)) throw httpError(400, '项目状态无效');

  const name = trim(input.name ?? existing?.name);
  if (!name) throw httpError(400, '请填写项目名称');
  if (status !== WON && !category) throw httpError(400, '进行中的项目必须选择 new 或 renew 类型');

  const skus = parseSkus(input.skus !== undefined ? input.skus : existing?.skus);
  const serviceOnly = isServiceOnly(skus);
  const openEnded = isOpenEnded(skus);
  const skuQty = parseSkuQty(input.skuQty !== undefined ? input.skuQty : existing?.skuQty, skus);
  const skuPrice = parseSkuPrice(input.skuPrice !== undefined ? input.skuPrice : existing?.skuPrice, skus);
  const skuDiscount = parseSkuDiscount(
    input.skuDiscount !== undefined ? input.skuDiscount : existing?.skuDiscount,
    skus
  );
  const startDate = trim(input.startDate ?? existing?.startDate) || null;
  const expiryDate = trim(input.expiryDate ?? existing?.expiryDate) || null;
  const termYears =
    status === WON && !serviceOnly && !openEnded
      ? termYearsFromDates(startDate, expiryDate)
      : 1;
  const multiYear = status === WON && !serviceOnly && !openEnded && termYears > 1;
  // 金额以 SKU 明细为准（订阅类：实际单价 × 数量 × 订阅年限；一次性 SKU 不乘年限）；
  // 老项目没有明细金额时才回退到传入的总额
  const skuTotal = skuAmountTotal(skus, skuQty, skuPrice, termYears);
  const expectedAmount = skuTotal != null ? skuTotal : num(input.expectedAmount ?? existing?.expectedAmount, 0);
  if (expectedAmount < 0) throw httpError(400, '预计金额不能小于 0');

  let contractAmount =
    input.contractAmount !== undefined ? input.contractAmount : existing?.contractAmount;
  contractAmount = contractAmount == null || contractAmount === '' ? null : num(contractAmount, NaN);
  if (skuTotal != null) contractAmount = skuTotal;
  if (status === WON) {
    if (!Number.isFinite(contractAmount) || contractAmount <= 0) throw httpError(400, '已签项目必须填写成交金额');
    // PS 人天服务不保存订阅期限；TokenLab Credits 只要求开始时间，不要求到期时间。
    if (!serviceOnly) {
      if (!startDate) throw httpError(400, '已签项目必须填写订阅开始时间');
      if (!openEnded) {
        if (!expiryDate) throw httpError(400, '已签项目必须填写订阅到期时间');
        if (startDate > expiryDate) throw httpError(400, '订阅开始时间不能晚于到期时间');
      }
    }
  } else if (status === ACTIVE) {
    contractAmount = null;
    // 续约项目允许带原订阅到期日用于提醒；新签项目不保存合同周期。
    if (category !== 'renew') {
      const activePayment = resolvePayment({
        method: input.paymentMethod !== undefined ? input.paymentMethod : existing?.paymentMethod,
        plan: input.paymentPlan !== undefined ? input.paymentPlan : existing?.paymentPlan,
        total: expectedAmount,
        status,
        termYears,
        multiYear,
      });
      return {
        name,
        customerId,
        partnerId: partnerId || null,
        category,
        status,
        contact: trim(input.contact ?? existing?.contact),
        expectedAmount,
        contractAmount: null,
        startDate: null,
        expiryDate: null,
        skus,
        skuQty,
        skuPrice,
        skuDiscount,
        paymentMethod: activePayment.paymentMethod,
        paymentPlan: activePayment.paymentPlan,
        lastFollowUp: trim(input.lastFollowUp ?? existing?.lastFollowUp) || null,
      };
    }
  }

  const payment = resolvePayment({
    method: input.paymentMethod !== undefined ? input.paymentMethod : existing?.paymentMethod,
    plan: input.paymentPlan !== undefined ? input.paymentPlan : existing?.paymentPlan,
    total: status === WON ? contractAmount : expectedAmount,
    status,
    termYears,
    multiYear,
  });

  return {
    name,
    customerId,
    partnerId: partnerId || null,
    category,
    status,
    contact: trim(input.contact ?? existing?.contact),
    expectedAmount,
    contractAmount: status === WON ? contractAmount : null,
    startDate: status === WON && !serviceOnly ? startDate : null,
    expiryDate: (serviceOnly || openEnded) ? null : expiryDate,
    skus,
    skuQty,
    skuPrice,
    skuDiscount,
    paymentMethod: payment.paymentMethod,
    paymentPlan: payment.paymentPlan,
    lastFollowUp: trim(input.lastFollowUp ?? existing?.lastFollowUp) || null,
  };
}

function insertProject(input, forced = {}) {
  const row = validateProjectPayload({ ...input, ...forced });
  const id = trim(input.id) || uid();
  if (db.prepare(`SELECT 1 FROM projects WHERE id = ?`).get(id)) throw httpError(409, '项目 id 已存在');
  db.prepare(`
    INSERT INTO projects (
      id, name, customerId, partnerId, category, status, contact,
      expectedAmount, contractAmount, skus, skuQty, skuPrice, skuDiscount,
      paymentMethod, paymentPlan,
      lastFollowUp,
      startDate, expiryDate, sourceProjectId, lostAt, watchedAt, closedAt, createdAt
    ) VALUES (
      @id, @name, @customerId, @partnerId, @category, @status, @contact,
      @expectedAmount, @contractAmount, @skus, @skuQty, @skuPrice, @skuDiscount,
      @paymentMethod, @paymentPlan,
      @lastFollowUp,
      @startDate, @expiryDate, @sourceProjectId, NULL, NULL, NULL, @createdAt
    )
  `).run({
    ...row,
    id,
    skus: JSON.stringify(row.skus),
    skuQty: JSON.stringify(row.skuQty || {}),
    skuPrice: JSON.stringify(row.skuPrice || {}),
    skuDiscount: JSON.stringify(row.skuDiscount || {}),
    paymentMethod: row.paymentMethod || 'once',
    paymentPlan: JSON.stringify(row.paymentPlan || {}),
    sourceProjectId: trim(forced.sourceProjectId) || null,
    createdAt: new Date().toISOString().slice(0, 19).replace('T', ' '),
  });
  return projectById(id);
}

function customerProjectCounts(customerId) {
  const counts = db
    .prepare(`
      SELECT
        SUM(CASE WHEN status IN ('active', 'watching') THEN 1 ELSE 0 END) AS activeCount,
        SUM(CASE WHEN status = 'won' THEN 1 ELSE 0 END) AS signedCount,
        COUNT(*) AS totalCount
      FROM projects WHERE customerId = ?
    `)
    .get(customerId);
  return {
    activeProjectCount: Number(counts?.activeCount) || 0,
    signedProjectCount: Number(counts?.signedCount) || 0,
    totalProjectCount: Number(counts?.totalCount) || 0,
  };
}

function updateFollowUpsForProject(projectId) {
  const last = db
    .prepare(`SELECT createdAt FROM notes WHERE projectId = ? ORDER BY createdAt DESC LIMIT 1`)
    .get(projectId);
  if (!last) {
    db.prepare(`UPDATE projects SET lastFollowUp = NULL WHERE id = ?`).run(projectId);
    return;
  }
  const local = localDateOfDb(last.createdAt);
  if (Number.isNaN(local.getTime())) return;
  db.prepare(`UPDATE projects SET lastFollowUp = ? WHERE id = ?`).run(dateKey(local), projectId);
}

function syncRenewals() {
  const candidates = db
    .prepare(`
      SELECT p.*
      FROM projects p
      WHERE p.status = 'won'
        AND p.expiryDate IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM projects newer
          WHERE newer.customerId = p.customerId
            AND newer.status = 'won'
            AND newer.expiryDate IS NOT NULL
            AND (
              newer.expiryDate > p.expiryDate
              OR (newer.expiryDate = p.expiryDate AND newer.createdAt > p.createdAt)
            )
        )
        AND NOT EXISTS (
          SELECT 1 FROM projects renewal
          WHERE renewal.sourceProjectId = p.id
        )
      ORDER BY p.expiryDate ASC
    `)
    .all();

  let created = 0;
  const tx = db.transaction(() => {
    for (const project of candidates) {
      if (!isWithinRenewWindow(project.expiryDate)) continue;
      const customer = customerById(project.customerId);
      if (!customer) continue;
      const skus = parseSkus(project.skus);
      insertProject(
        {
          name: `${project.name} · 续约`,
          customerId: project.customerId,
          partnerId: project.partnerId,
          category: 'renew',
          status: ACTIVE,
          contact: project.contact,
          expectedAmount: project.contractAmount || project.expectedAmount || 0,
          skus,
          skuQty: parseSkuQty(project.skuQty, skus),
          skuPrice: parseSkuPrice(project.skuPrice, skus),
          skuDiscount: parseSkuDiscount(project.skuDiscount, skus),
          lastFollowUp: '',
        },
        { sourceProjectId: project.id, expiryDate: project.expiryDate }
      );
      created += 1;
    }
  });
  tx();
  return { created, renewWindowDays: RENEW_WINDOW_DAYS };
}

function isWithinRenewWindow(expiryDate) {
  const days = daysUntil(expiryDate);
  return days != null && days <= RENEW_WINDOW_DAYS;
}

// ---- 回款进度 ----
// 签约时按付款方式拆出待回款批次：
// - 一次性付款：1 个批次，应开票日 = 订阅开始时间；
// - 一次性订阅多年 + 逐年付款：按年拆成 N 个批次，应开票日 = 开始时间 + (N-1) 年（每年签约周年日才进入待办）；
// - 其他分批付款（custom）：批次与金额直接读项目详情里的 paymentPlan，签约后即全部进入待办。
function addYearsDate(dateStr, years) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr || '');
  if (!m) return localToday();
  const year = Number(m[1]) + years;
  const month = Number(m[2]);
  const lastDay = new Date(year, month, 0).getDate();
  const day = Math.min(Number(m[3]), lastDay);
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

function batchKey(batch) {
  return `${batch.batchNo}|${batch.batchLabel}|${batch.dueDate}|${roundMoney(batch.amount)}`;
}

function buildReceivableBatches(project) {
  const total = roundMoney(Number(project.contractAmount) || 0);
  if (total <= 0) return [];
  const start = project.startDate || localToday();
  const method = project.paymentMethod === 'installment' ? 'installment' : 'once';
  if (method === 'once') {
    return [{ batchNo: 1, batchLabel: '一次性付款', amount: total, dueDate: start }];
  }
  const plan = parsePaymentPlanRaw(project.paymentPlan);
  const rawAmounts = Array.isArray(plan.amounts)
    ? plan.amounts.map(roundMoney).filter((value) => Number.isFinite(value) && value > 0)
    : [];
  const rawCount = Number(plan.count);
  const count = Number.isInteger(rawCount) && rawCount > 0 ? rawCount : rawAmounts.length;
  if (plan.mode === 'yearly') {
    const n = Math.max(1, count);
    const amounts = rawAmounts.length === n ? rawAmounts : splitEvenly(total, n);
    return amounts.map((amount, index) => ({
      batchNo: index + 1,
      batchLabel: `第 ${index + 1} 年`,
      amount: roundMoney(amount),
      dueDate: addYearsDate(start, index),
    }));
  }
  const amounts = rawAmounts.length ? rawAmounts : [total];
  return amounts.map((amount, index) => ({
    batchNo: index + 1,
    batchLabel: `第 ${index + 1} 批`,
    amount: roundMoney(amount),
    dueDate: start,
  }));
}

/**
 * 把已签项目同步到 receivables 表。
 * - 未赢单项目：清掉它的回款记录；
 * - 已签项目：按当前付款方式算批次签名，签名没变就不动（已点回款的批次保持删除）；
 *   签名变了（改了金额 / 订阅期限 / 付款方式）才重建，已回款的批次按 receivableSettled 跳过，
 *   已开票状态按批次号保留。
 */
function syncReceivables(projectId) {
  const project = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(projectId);
  if (!project) return 0;
  if (project.status !== WON) {
    db.transaction(() => {
      db.prepare(`DELETE FROM receivables WHERE projectId = ?`).run(project.id);
      db.prepare(`UPDATE projects SET receivableKey = '', receivableSettled = '[]' WHERE id = ?`).run(project.id);
    })();
    return 0;
  }
  const batches = buildReceivableBatches(project);
  const signature = JSON.stringify(batches);
  if (project.receivableKey === signature) return 0;
  let settled = [];
  try {
    const parsed = JSON.parse(project.receivableSettled || '[]');
    if (Array.isArray(parsed)) settled = parsed;
  } catch {
    settled = [];
  }
  const settledSet = new Set(settled);
  const existing = db.prepare(`SELECT batchNo, invoiced, invoicedAt FROM receivables WHERE projectId = ?`).all(project.id);
  const existingByNo = new Map(existing.map((row) => [row.batchNo, row]));
  const keep = batches.filter((batch) => !settledSet.has(batchKey(batch)));
  db.transaction(() => {
    db.prepare(`DELETE FROM receivables WHERE projectId = ?`).run(project.id);
    const insert = db.prepare(`
      INSERT INTO receivables (id, projectId, customerId, batchNo, batchLabel, amount, dueDate, invoiced, invoicedAt, createdAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    `);
    for (const batch of keep) {
      const prev = existingByNo.get(batch.batchNo);
      const invoiced = prev && prev.invoiced ? 1 : 0;
      insert.run(
        uid(),
        project.id,
        project.customerId,
        batch.batchNo,
        batch.batchLabel,
        batch.amount,
        batch.dueDate,
        invoiced,
        invoiced ? prev.invoicedAt : null
      );
    }
    db.prepare(`UPDATE projects SET receivableKey = ? WHERE id = ?`).run(signature, project.id);
  })();
  return keep.length;
}

function syncAllReceivables() {
  const rows = db.prepare(`SELECT id FROM projects WHERE status = 'won'`).all();
  let changed = 0;
  for (const row of rows) changed += syncReceivables(row.id);
  return { changed };
}

const RECEIVABLE_SELECT = `
  SELECT
    r.id, r.projectId, r.customerId, r.batchNo, r.batchLabel, r.amount, r.dueDate,
    r.invoiced, r.invoicedAt,
    p.name AS projectName, p.category, p.paymentMethod, p.startDate, p.expiryDate, p.contractAmount,
    c.name AS customerName
  FROM receivables r
  JOIN projects p ON p.id = r.projectId
  JOIN customers c ON c.id = r.customerId
`;

function withReceivable(row) {
  if (!row) return row;
  return { ...row, invoiced: !!row.invoiced };
}

const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
});

app.get('/api/health', (req, res) => res.json({ ok: true }));

// ---- 材料库 ----
app.get('/api/materials', (req, res, next) => {
  try {
    const rows = db
      .prepare(`SELECT id, name, storedName, mime, size, ext, note, createdAt FROM materials ORDER BY createdAt DESC`)
      .all();
    res.json(rows.map((m) => ({ ...m, url: `/uploads/${encodeURIComponent(m.storedName)}` })));
  } catch (err) {
    next(err);
  }
});

app.post('/api/materials', upload.single('file'), (req, res, next) => {
  try {
    if (!req.file) throw httpError(400, '未接收到文件，请选择要上传的文件');
    const originalName = toUtf8(req.file.originalname);
    const ext = path.extname(originalName).toLowerCase();
    const id = uid();
    const note = toUtf8(String(req.body.note || '')).trim();
    db.prepare(
      `INSERT INTO materials (id, name, storedName, mime, size, ext, note) VALUES (@id, @name, @storedName, @mime, @size, @ext, @note)`
    ).run({
      id,
      name: originalName,
      storedName: req.file.filename,
      mime: req.file.mimetype,
      size: req.file.size,
      ext,
      note,
    });
    const saved = db.prepare(`SELECT * FROM materials WHERE id = ?`).get(id);
    res.status(201).json({ ...saved, url: `/uploads/${encodeURIComponent(saved.storedName)}` });
  } catch (err) {
    if (req.file) fs.unlink(req.file.path, () => {});
    next(err);
  }
});

app.get('/api/materials/:id/download', (req, res, next) => {
  try {
    const m = db.prepare(`SELECT * FROM materials WHERE id = ?`).get(req.params.id);
    if (!m) return res.status(404).json({ error: '文件不存在' });
    const filePath = path.join(UPLOAD_DIR, m.storedName);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: '文件已丢失' });
    res.download(filePath, m.name);
  } catch (err) {
    next(err);
  }
});

app.delete('/api/materials/:id', (req, res, next) => {
  try {
    const m = db.prepare(`SELECT * FROM materials WHERE id = ?`).get(req.params.id);
    if (!m) return res.status(404).json({ error: '文件不存在' });
    db.prepare(`DELETE FROM materials WHERE id = ?`).run(req.params.id);
    fs.unlink(path.join(UPLOAD_DIR, m.storedName), () => {});
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// ---- 备注归档 ----
const ARCHIVE_DIR = path.join(__dirname, 'data', 'archive');
const ARCHIVE_FILE = path.join(ARCHIVE_DIR, 'notes-archive.jsonl');

function archiveOldNotes() {
  try {
    const rows = db.prepare(`SELECT * FROM notes WHERE createdAt < datetime('now', '-1 month')`).all();
    if (!rows.length) return 0;
    fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
    const payload =
      rows.map((r) => JSON.stringify({ ...r, archivedAt: new Date().toISOString() })).join('\n') + '\n';
    fs.appendFileSync(ARCHIVE_FILE, payload, 'utf8');
    const deleted = db.prepare(`DELETE FROM notes WHERE createdAt < datetime('now', '-1 month')`).run().changes;
    db.exec('VACUUM');
    console.log(`🧹 已归档 ${deleted} 条超过 1 个月的备注`);
    return deleted;
  } catch (err) {
    console.error('归档旧备注失败：', err.message);
    return 0;
  }
}

// ---- 客户备注 ----
// 客户级：projectId 为空；项目级：projectId 有值。合作伙伴仍走 partner。
app.get('/api/notes', (req, res, next) => {
  try {
    const customerType = trim(req.query.customerType);
    const customerId = trim(req.query.customerId);
    const projectId = trim(req.query.projectId);
    if (!['customer', 'partner'].includes(customerType)) {
      throw httpError(400, 'customerType 必须为 customer 或 partner');
    }
    if (!customerId) throw httpError(400, '缺少 customerId');
    archiveOldNotes();
    let rows;
    if (customerType === 'partner') {
      rows = db
        .prepare(`SELECT n.*, NULL AS projectName FROM notes n WHERE n.customerType = 'partner' AND n.customerId = ? ORDER BY n.createdAt DESC`)
        .all(customerId);
    } else if (projectId) {
      const project = projectById(projectId);
      if (!project) throw httpError(404, '项目不存在');
      if (project.customerId !== customerId) throw httpError(400, '项目不属于该客户');
      rows = db
        .prepare(`
          SELECT n.*, p.name AS projectName
          FROM notes n LEFT JOIN projects p ON p.id = n.projectId
          WHERE n.customerType = 'customer' AND n.customerId = ? AND n.projectId = ?
          ORDER BY n.createdAt DESC
        `)
        .all(customerId, projectId);
    } else {
      rows = db
        .prepare(`
          SELECT n.*, p.name AS projectName
          FROM notes n LEFT JOIN projects p ON p.id = n.projectId
          WHERE n.customerType = 'customer' AND n.customerId = ?
          ORDER BY n.createdAt DESC
        `)
        .all(customerId);
    }
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

app.post('/api/notes', (req, res, next) => {
  try {
    const { id, customerType, customerId, projectId, content } = req.body || {};
    if (!trim(id)) throw httpError(400, '缺少 id');
    if (!['customer', 'partner'].includes(customerType)) throw httpError(400, '备注类型无效');
    if (!trim(customerId)) throw httpError(400, '缺少 customerId');
    if (!trim(content)) throw httpError(400, '备注内容不能为空');
    let linkedProject = null;
    if (customerType === 'customer') {
      ensureCustomerExists(customerId);
      if (trim(projectId)) {
        linkedProject = projectById(trim(projectId));
        if (!linkedProject) throw httpError(404, '项目不存在');
        if (linkedProject.customerId !== customerId) throw httpError(400, '项目不属于该客户');
      }
    }
    db.prepare(`INSERT INTO notes (id, customerType, customerId, projectId, content) VALUES (?, ?, ?, ?, ?)`).run(
      trim(id),
      customerType,
      trim(customerId),
      linkedProject?.id || null,
      trim(content)
    );
    if (linkedProject) updateFollowUpsForProject(linkedProject.id);
    const saved = db
      .prepare(`SELECT n.*, p.name AS projectName FROM notes n LEFT JOIN projects p ON p.id = n.projectId WHERE n.id = ?`)
      .get(trim(id));
    res.status(201).json(saved);
  } catch (err) {
    next(err);
  }
});

app.put('/api/notes/:id', (req, res, next) => {
  try {
    const content = trim(req.body?.content);
    if (!content) throw httpError(400, '备注内容不能为空');
    const result = db.prepare(`UPDATE notes SET content = ? WHERE id = ?`).run(content, req.params.id);
    if (!result.changes) throw httpError(404, '备注不存在');
    const saved = db.prepare(`SELECT * FROM notes WHERE id = ?`).get(req.params.id);
    if (saved.projectId) updateFollowUpsForProject(saved.projectId);
    res.json(saved);
  } catch (err) {
    next(err);
  }
});

app.delete('/api/notes/:id', (req, res, next) => {
  try {
    const saved = db.prepare(`SELECT * FROM notes WHERE id = ?`).get(req.params.id);
    if (!saved) throw httpError(404, '备注不存在');
    db.prepare(`DELETE FROM notes WHERE id = ?`).run(req.params.id);
    if (saved.projectId) updateFollowUpsForProject(saved.projectId);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// ---- 客户主档 ----
app.get('/api/customers', (req, res, next) => {
  try {
    const customers = db.prepare(`SELECT * FROM customers ORDER BY createdAt DESC, name ASC`).all();
    res.json(customers.map((c) => ({ ...c, ...customerProjectCounts(c.id) })));
  } catch (err) {
    next(err);
  }
});

app.post('/api/customers', (req, res, next) => {
  try {
    const name = normalizeCustomerName(req.body?.name);
    if (!name) throw httpError(400, '请填写客户名称');
    if (db.prepare(`SELECT 1 FROM customers WHERE name = ?`).get(name)) {
      throw httpError(409, `客户「${name}」已存在`);
    }
    const id = trim(req.body?.id) || uid();
    db.prepare(`INSERT INTO customers (id, name, contact) VALUES (?, ?, ?)`).run(
      id,
      name,
      trim(req.body?.contact)
    );
    res.status(201).json(db.prepare(`SELECT * FROM customers WHERE id = ?`).get(id));
  } catch (err) {
    next(err);
  }
});

app.put('/api/customers/:id', (req, res, next) => {
  try {
    const existing = customerById(req.params.id);
    if (!existing) throw httpError(404, '客户不存在');
    const name = normalizeCustomerName(req.body?.name ?? existing.name);
    if (!name) throw httpError(400, '客户名称不能为空');
    const clash = db.prepare(`SELECT id FROM customers WHERE name = ? AND id != ?`).get(name, existing.id);
    if (clash) throw httpError(409, `客户「${name}」已存在`);
    db.prepare(`UPDATE customers SET name = ?, contact = ? WHERE id = ?`).run(
      name,
      trim(req.body?.contact ?? existing.contact),
      existing.id
    );
    res.json(db.prepare(`SELECT * FROM customers WHERE id = ?`).get(existing.id));
  } catch (err) {
    next(err);
  }
});

app.delete('/api/customers/:id', (req, res, next) => {
  try {
    const existing = customerById(req.params.id);
    if (!existing) throw httpError(404, '客户不存在');
    const count = Number(db.prepare(`SELECT COUNT(*) AS c FROM projects WHERE customerId = ?`).get(existing.id).c);
    if (count > 0) throw httpError(409, `客户「${existing.name}」还有 ${count} 个项目，不能删除`);
    db.transaction(() => {
      db.prepare(`UPDATE deals SET customerId = NULL WHERE customerId = ?`).run(existing.id);
      db.prepare(`DELETE FROM notes WHERE customerType = 'customer' AND customerId = ?`).run(existing.id);
      db.prepare(`DELETE FROM customers WHERE id = ?`).run(existing.id);
    })();
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// ---- 项目 ----
app.get('/api/projects', (req, res, next) => {
  try {
    const filters = [];
    const args = [];
    if (trim(req.query.status)) {
      filters.push('p.status = ?');
      args.push(trim(req.query.status));
    }
    if (trim(req.query.category)) {
      filters.push('p.category = ?');
      args.push(trim(req.query.category));
    }
    if (trim(req.query.customerId)) {
      filters.push('p.customerId = ?');
      args.push(trim(req.query.customerId));
    }
    const where = filters.length ? ` WHERE ${filters.join(' AND ')}` : '';
    const rows = db.prepare(`${PROJECT_SELECT}${where} ORDER BY p.createdAt DESC, p.name ASC`).all(...args);
    res.json(rows.map(withSkus));
  } catch (err) {
    next(err);
  }
});

app.get('/api/projects/:id', (req, res, next) => {
  try {
    const project = projectById(req.params.id);
    if (!project) throw httpError(404, '项目不存在');
    res.json(withSkus(project));
  } catch (err) {
    next(err);
  }
});

app.post('/api/projects', (req, res, next) => {
  try {
    const project = insertProject(req.body || {}, { status: ACTIVE });
    res.status(201).json(withSkus(project));
  } catch (err) {
    next(err);
  }
});

app.put('/api/projects/:id', (req, res, next) => {
  try {
    const existing = projectById(req.params.id);
    if (!existing) throw httpError(404, '项目不存在');
    const input = { ...existing, ...(req.body || {}), status: existing.status };
    if (existing.status === WON && trim(input.customerId) !== existing.customerId) {
      throw httpError(400, '已签项目不能更换最终客户');
    }
    const row = validateProjectPayload(input, existing);
    db.prepare(`
      UPDATE projects SET
        name = @name,
        customerId = @customerId,
        partnerId = @partnerId,
        category = @category,
        contact = @contact,
        expectedAmount = @expectedAmount,
        contractAmount = @contractAmount,
        skus = @skus,
        skuQty = @skuQty,
        skuPrice = @skuPrice,
        skuDiscount = @skuDiscount,
        paymentMethod = @paymentMethod,
        paymentPlan = @paymentPlan,
        lastFollowUp = @lastFollowUp,
        startDate = @startDate,
        expiryDate = @expiryDate
      WHERE id = @id
    `).run({
      ...row,
      id: existing.id,
      skus: JSON.stringify(row.skus),
      skuQty: JSON.stringify(row.skuQty || {}),
      skuPrice: JSON.stringify(row.skuPrice || {}),
      skuDiscount: JSON.stringify(row.skuDiscount || {}),
      paymentMethod: row.paymentMethod || 'once',
      paymentPlan: JSON.stringify(row.paymentPlan || {}),
    });
    if (existing.status === WON) {
      db.prepare(`UPDATE deals SET amount = ? WHERE projectId = ?`).run(
        Number(row.contractAmount) || 0,
        existing.id
      );
      syncReceivables(existing.id);
    }
    res.json(withSkus(projectById(existing.id)));
  } catch (err) {
    next(err);
  }
});

app.delete('/api/projects/:id', (req, res, next) => {
  try {
    const existing = projectById(req.params.id);
    if (!existing) throw httpError(404, '项目不存在');
    const deals = Number(db.prepare(`SELECT COUNT(*) AS c FROM deals WHERE projectId = ?`).get(existing.id).c);
    if (deals > 0) throw httpError(409, '该项目已有成交记录，不能删除');
    db.transaction(() => {
      db.prepare(`DELETE FROM notes WHERE projectId = ?`).run(existing.id);
      db.prepare(`DELETE FROM receivables WHERE projectId = ?`).run(existing.id);
      db.prepare(`UPDATE projects SET sourceProjectId = NULL WHERE sourceProjectId = ?`).run(existing.id);
      db.prepare(`DELETE FROM projects WHERE id = ?`).run(existing.id);
    })();
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

app.post('/api/projects/:id/win', (req, res, next) => {
  try {
    const existing = projectById(req.params.id);
    if (!existing) throw httpError(404, '项目不存在');
    if (existing.status === LOST) throw httpError(409, 'Lost 项目需先恢复后才能赢单');
    if (existing.status === WATCHING) throw httpError(409, '长期观察项目需先恢复跟进后才能赢单');

    const body = req.body || {};
    const startDate = trim(body.startDate);
    const expiryDate = trim(body.expiryDate);
    const skus = body.skus !== undefined ? parseSkus(body.skus) : parseSkus(existing.skus);
    const serviceOnly = isServiceOnly(skus);
    const openEnded = isOpenEnded(skus);
    const skuQty = parseSkuQty(body.skuQty !== undefined ? body.skuQty : existing.skuQty, skus);
    const skuPrice = parseSkuPrice(body.skuPrice !== undefined ? body.skuPrice : existing.skuPrice, skus);
    const skuDiscount = parseSkuDiscount(
      body.skuDiscount !== undefined ? body.skuDiscount : existing.skuDiscount,
      skus
    );
    // 成交金额优先按 SKU 明细汇总（含订阅年限），老项目没有明细金额时才用传入值
    const termYears = serviceOnly || openEnded ? 1 : termYearsFromDates(startDate, expiryDate);
    const skuTotal = skuAmountTotal(skus, skuQty, skuPrice, termYears);
    const amount = skuTotal != null ? skuTotal : num(body.contractAmount, 0);
    if (amount <= 0) throw httpError(400, '成交金额必须大于 0');
    if (!serviceOnly) {
      if (!startDate) throw httpError(400, '请选择订阅开始时间');
      if (!openEnded) {
        if (!expiryDate) throw httpError(400, '请选择订阅到期时间');
        if (startDate > expiryDate) throw httpError(400, '订阅开始时间不能晚于到期时间');
      }
    }
    const multiYear = !serviceOnly && !openEnded && termYears > 1;
    const payment = resolvePayment({
      method: body.paymentMethod !== undefined ? body.paymentMethod : existing.paymentMethod,
      plan: body.paymentPlan !== undefined ? body.paymentPlan : existing.paymentPlan,
      total: amount,
      status: WON,
      termYears,
      multiYear,
    });

    const dealId = db.transaction(() => {
      db.prepare(`
        UPDATE projects SET
          status = 'won',
          contractAmount = ?,
          startDate = ?,
          expiryDate = ?,
          skus = ?,
          skuQty = ?,
          skuPrice = ?,
          skuDiscount = ?,
          paymentMethod = ?,
          paymentPlan = ?,
          lostAt = NULL,
          watchedAt = NULL,
          closedAt = NULL
        WHERE id = ?
      `).run(
        amount,
        serviceOnly ? null : startDate,
        (serviceOnly || openEnded) ? null : expiryDate,
        JSON.stringify(skus),
        JSON.stringify(skuQty),
        JSON.stringify(skuPrice),
        JSON.stringify(skuDiscount),
        payment.paymentMethod,
        JSON.stringify(payment.paymentPlan),
        existing.id
      );

      const oldDeal = db.prepare(`SELECT * FROM deals WHERE projectId = ?`).get(existing.id);
      if (oldDeal) return oldDeal.id;
      const id = uid();
      db.prepare(`
        INSERT INTO deals (id, customer, type, amount, date, projectId, customerId)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        existing.customerName,
        existing.category === 'renew' ? 'renewal' : 'new',
        amount,
        localToday(),
        existing.id,
        existing.customerId
      );
      return id;
    })();
    syncReceivables(existing.id);
    res.json({ project: withSkus(projectById(existing.id)), dealId, dealCreated: !!dealId });
  } catch (err) {
    next(err);
  }
});

app.post('/api/projects/:id/renew', (req, res, next) => {
  try {
    const source = projectById(req.params.id);
    if (!source) throw httpError(404, '项目不存在');
    if (source.status !== WON) throw httpError(409, '只有已签项目才能新建续约');
    if (isServiceOnly(parseSkus(source.skus))) {
      throw httpError(409, 'PS 人天服务是一次性交付，没有订阅期限，不需要续约');
    }
    if (isOpenEnded(parseSkus(source.skus)) || !source.expiryDate) {
      throw httpError(409, '该项目不限定订阅结束时间，不需要续约');
    }
    const activeRenew = db
      .prepare(`SELECT id FROM projects WHERE sourceProjectId = ? AND status IN ('active', 'watching') LIMIT 1`)
      .get(source.id);
    if (activeRenew) throw httpError(409, '这个已签项目已有进行中的续约项目');
    const body = req.body || {};
    const skus = body.skus !== undefined ? parseSkus(body.skus) : parseSkus(source.skus);
    const renewal = insertProject(
      {
        id: body.id || uid(),
        name: trim(body.name) || `${source.name} · 续约`,
        customerId: source.customerId,
        partnerId: body.partnerId !== undefined ? body.partnerId : source.partnerId,
        category: 'renew',
        status: ACTIVE,
        contact: body.contact ?? source.contact,
        expectedAmount:
          body.expectedAmount !== undefined
            ? body.expectedAmount
            : source.contractAmount || source.expectedAmount || 0,
        skus,
        skuQty: body.skuQty !== undefined ? body.skuQty : parseSkuQty(source.skuQty, skus),
        skuPrice: body.skuPrice !== undefined ? body.skuPrice : parseSkuPrice(source.skuPrice, skus),
        skuDiscount:
          body.skuDiscount !== undefined ? body.skuDiscount : parseSkuDiscount(source.skuDiscount, skus),
        lastFollowUp: body.lastFollowUp || '',
        expiryDate: body.expiryDate || source.expiryDate,
      },
      { sourceProjectId: source.id }
    );
    res.status(201).json(withSkus(renewal));
  } catch (err) {
    next(err);
  }
});

function changeProjectStatus(id, target) {
  const existing = projectById(id);
  if (!existing) throw httpError(404, '项目不存在');
  if (existing.status === WON && target === LOST) throw httpError(409, '已签项目不能标记为 Lost');
  const today = localToday();
  if (target === LOST) {
    db.prepare(`
      UPDATE projects SET status = 'lost', lostAt = ?, watchedAt = NULL, closedAt = ?
      WHERE id = ?
    `).run(today, today, id);
  } else if (target === WATCHING) {
    if (existing.status !== ACTIVE) throw httpError(409, '只有进行中的项目才能转为长期观察');
    db.prepare(`
      UPDATE projects SET status = 'watching', watchedAt = ?, lostAt = NULL, closedAt = NULL
      WHERE id = ?
    `).run(today, id);
  } else {
    db.prepare(`
      UPDATE projects SET status = 'active', lostAt = NULL, watchedAt = NULL, closedAt = NULL
      WHERE id = ?
    `).run(id);
  }
  return withSkus(projectById(id));
}

app.post('/api/projects/:id/lost', (req, res, next) => {
  try {
    res.json(changeProjectStatus(req.params.id, LOST));
  } catch (err) {
    next(err);
  }
});

app.post('/api/projects/:id/watch', (req, res, next) => {
  try {
    res.json(changeProjectStatus(req.params.id, WATCHING));
  } catch (err) {
    next(err);
  }
});

app.post('/api/projects/:id/restore', (req, res, next) => {
  try {
    const project = projectById(req.params.id);
    if (!project) throw httpError(404, '项目不存在');
    if (![LOST, WATCHING].includes(project.status)) throw httpError(409, '该项目不需要恢复');
    res.json(changeProjectStatus(project.id, ACTIVE));
  } catch (err) {
    next(err);
  }
});

app.post('/api/sync/renewals', (req, res, next) => {
  try {
    res.json({ ok: true, ...syncRenewals() });
  } catch (err) {
    next(err);
  }
});

// ---- 成交 ----
// ---- 回款进度 ----
app.get('/api/receivables', (req, res, next) => {
  try {
    const rows = db
      .prepare(`${RECEIVABLE_SELECT} WHERE r.dueDate <= ? ORDER BY r.dueDate ASC, r.batchNo ASC`)
      .all(localToday());
    res.json(rows.map(withReceivable));
  } catch (err) {
    next(err);
  }
});

app.put('/api/receivables/:id', (req, res, next) => {
  try {
    const existing = db.prepare(`SELECT * FROM receivables WHERE id = ?`).get(req.params.id);
    if (!existing) throw httpError(404, '回款记录不存在');
    const body = req.body || {};
    if (body.invoiced === undefined) throw httpError(400, '缺少是否开票');
    const invoiced = body.invoiced === true || body.invoiced === 1 || body.invoiced === '1';
    const invoicedAt = invoiced ? (existing.invoiced ? existing.invoicedAt : localToday()) : null;
    db.prepare(`UPDATE receivables SET invoiced = ?, invoicedAt = ? WHERE id = ?`).run(
      invoiced ? 1 : 0,
      invoicedAt,
      existing.id
    );
    res.json(withReceivable(db.prepare(`${RECEIVABLE_SELECT} WHERE r.id = ?`).get(existing.id)));
  } catch (err) {
    next(err);
  }
});

// 点「已回款」：删除这条回款记录，并把批次 key 记到项目的 receivableSettled 里，后续编辑项目不会重建
app.delete('/api/receivables/:id', (req, res, next) => {
  try {
    const existing = db.prepare(`SELECT * FROM receivables WHERE id = ?`).get(req.params.id);
    if (!existing) throw httpError(404, '回款记录不存在');
    const project = db.prepare(`SELECT receivableSettled FROM projects WHERE id = ?`).get(existing.projectId);
    let settled = [];
    try {
      const parsed = JSON.parse(project?.receivableSettled || '[]');
      if (Array.isArray(parsed)) settled = parsed;
    } catch {
      settled = [];
    }
    const key = batchKey({
      batchNo: existing.batchNo,
      batchLabel: existing.batchLabel,
      dueDate: existing.dueDate,
      amount: roundMoney(existing.amount),
    });
    if (!settled.includes(key)) settled.push(key);
    db.transaction(() => {
      db.prepare(`DELETE FROM receivables WHERE id = ?`).run(existing.id);
      if (project) {
        db.prepare(`UPDATE projects SET receivableSettled = ? WHERE id = ?`).run(
          JSON.stringify(settled),
          existing.projectId
        );
      }
    })();
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

const DEAL_SELECT = `
  SELECT d.*, p.name AS projectName, c.name AS customerName
  FROM deals d
  LEFT JOIN projects p ON p.id = d.projectId
  LEFT JOIN customers c ON c.id = d.customerId
`;

app.get('/api/deals', (req, res, next) => {
  try {
    res.json(db.prepare(`${DEAL_SELECT} ORDER BY d.date DESC, d.createdAt DESC`).all());
  } catch (err) {
    next(err);
  }
});

app.post('/api/deals', (req, res, next) => {
  try {
    const projectId = trim(req.body?.projectId);
    if (!projectId) throw httpError(400, '请选择成交对应的已签项目');
    const project = projectById(projectId);
    if (!project) throw httpError(404, '项目不存在');
    if (project.status !== WON) throw httpError(409, '只有已签项目才能记录成交');
    if (db.prepare(`SELECT 1 FROM deals WHERE projectId = ?`).get(projectId)) {
      throw httpError(409, '该项目已有一条成交记录');
    }
    const amount = num(req.body?.amount, project.contractAmount);
    if (amount <= 0) throw httpError(400, '成交金额必须大于 0');
    const date = trim(req.body?.date) || localToday();
    const id = trim(req.body?.id) || uid();
    db.prepare(`
      INSERT INTO deals (id, customer, type, amount, date, projectId, customerId)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      project.customerName,
      project.category === 'renew' ? 'renewal' : 'new',
      amount,
      date,
      project.id,
      project.customerId
    );
    res.status(201).json(db.prepare(`${DEAL_SELECT} WHERE d.id = ?`).get(id));
  } catch (err) {
    next(err);
  }
});

app.put('/api/deals/:id', (req, res, next) => {
  try {
    const existing = db.prepare(`SELECT * FROM deals WHERE id = ?`).get(req.params.id);
    if (!existing) throw httpError(404, '成交记录不存在');
    const amount = num(req.body?.amount ?? existing.amount, 0);
    if (amount <= 0) throw httpError(400, '成交金额必须大于 0');
    db.prepare(`UPDATE deals SET amount = ?, date = ? WHERE id = ?`).run(
      amount,
      trim(req.body?.date) || existing.date,
      existing.id
    );
    res.json(db.prepare(`${DEAL_SELECT} WHERE d.id = ?`).get(existing.id));
  } catch (err) {
    next(err);
  }
});

app.delete('/api/deals/:id', (req, res, next) => {
  try {
    const result = db.prepare(`DELETE FROM deals WHERE id = ?`).run(req.params.id);
    if (!result.changes) throw httpError(404, '成交记录不存在');
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// ---- 合作伙伴与工作记录 ----
const SIMPLE_TABLES = {
  partners: ['id', 'name', 'note'],
  worklogs: ['id', 'content', 'date'],
};

app.get('/api/:table', (req, res, next) => {
  const table = req.params.table;
  if (!SIMPLE_TABLES[table]) return res.status(404).json({ error: '未知资源' });
  try {
    const rows = db.prepare(`SELECT * FROM ${table} ORDER BY createdAt DESC`).all();
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

app.post('/api/:table', (req, res, next) => {
  const table = req.params.table;
  const columns = SIMPLE_TABLES[table];
  if (!columns) return res.status(404).json({ error: '未知资源' });
  try {
    const body = req.body || {};
    const id = trim(body.id) || uid();
    if (!id) throw httpError(400, '缺少 id');
    if (table === 'partners' && !trim(body.name)) throw httpError(400, '请填写合作伙伴名称');
    if (table === 'worklogs' && (!trim(body.content) || !trim(body.date))) {
      throw httpError(400, '工作记录内容和日期不能为空');
    }
    const row = { id };
    for (const key of columns) {
      if (key === 'id') continue;
      row[key] = trim(body[key]);
    }
    const keys = Object.keys(row);
    db.prepare(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map((k) => `@${k}`).join(', ')})`).run(row);
    res.status(201).json(db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id));
  } catch (err) {
    next(err);
  }
});

app.put('/api/:table/:id', (req, res, next) => {
  const table = req.params.table;
  const columns = SIMPLE_TABLES[table];
  if (!columns) return res.status(404).json({ error: '未知资源' });
  try {
    const existing = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(req.params.id);
    if (!existing) throw httpError(404, '记录不存在');
    const body = req.body || {};
    const row = { id: existing.id };
    for (const key of columns) {
      if (key === 'id') continue;
      row[key] = body[key] !== undefined ? trim(body[key]) : existing[key] || '';
    }
    db.prepare(
      `UPDATE ${table} SET ${columns.filter((c) => c !== 'id').map((c) => `${c} = @${c}`).join(', ')} WHERE id = @id`
    ).run(row);
    res.json(db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(existing.id));
  } catch (err) {
    next(err);
  }
});

app.delete('/api/:table/:id', (req, res, next) => {
  const table = req.params.table;
  if (!SIMPLE_TABLES[table]) return res.status(404).json({ error: '未知资源' });
  try {
    const existing = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(req.params.id);
    if (!existing) throw httpError(404, '记录不存在');
    db.transaction(() => {
      if (table === 'partners') {
        db.prepare(`UPDATE projects SET partnerId = NULL WHERE partnerId = ?`).run(existing.id);
        db.prepare(`DELETE FROM notes WHERE customerType = 'partner' AND customerId = ?`).run(existing.id);
      }
      db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(existing.id);
    })();
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

app.use(
  '/uploads',
  (req, res, next) => {
    const inlineExt = new Set(['.pdf', '.jpg', '.jpeg', '.png', '.gif', '.webp', '.html', '.htm', '.svg']);
    if (!inlineExt.has(path.extname(req.path).toLowerCase())) res.setHeader('Content-Disposition', 'attachment');
    next();
  },
  express.static(UPLOAD_DIR)
);

if (fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
  app.use(express.static(DIST_DIR));
  app.use((req, res, next) => {
    if (req.method !== 'GET') return next();
    res.sendFile(path.join(DIST_DIR, 'index.html'));
  });
}

app.use((err, req, res, next) => {
  const status = err.status || (err instanceof multer.MulterError ? 400 : 500);
  let message = err.message || '服务器错误';
  if (err instanceof multer.MulterError) {
    message =
      err.code === 'LIMIT_FILE_SIZE'
        ? `文件大小超出限制（最大 ${Math.round(MAX_UPLOAD_SIZE / 1024 / 1024)}MB）`
        : '文件上传失败，请重试';
  }
  if (status >= 500) console.error(err);
  res.status(status).json({ error: message });
});

export function startServer(port = PORT) {
  archiveOldNotes();
  try {
    const summary = syncRenewals();
    if (summary.created) console.log(`✅ 已自动创建 ${summary.created} 个续约项目`);
  } catch (err) {
    console.error('续约项目同步失败：', err.message);
  }
  try {
    const receivableSummary = syncAllReceivables();
    if (receivableSummary.changed) {
      console.log(`✅ 已同步 ${receivableSummary.changed} 条回款待办`);
    }
  } catch (err) {
    console.error('回款待办同步失败：', err.message);
  }
  return app.listen(port, () => {
    console.log(`✅ SMB 销售工作台 API 已启动：http://localhost:${port}`);
    console.log(`   数据库文件：${process.env.SMB_DB_FILE || path.join(__dirname, 'data', 'smb.db')}`);
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) startServer();

export { app, syncRenewals, syncReceivables, syncAllReceivables, updateFollowUpsForProject };
