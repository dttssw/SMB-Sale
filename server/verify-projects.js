import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smb-project-verify-'));
const dbFile = path.join(dir, 'legacy.db');

const legacy = new Database(dbFile);
legacy.pragma('journal_mode = WAL');
legacy.exec(`
  CREATE TABLE customers (id TEXT PRIMARY KEY, name TEXT NOT NULL, contact TEXT DEFAULT '', createdAt TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE partners (id TEXT PRIMARY KEY, name TEXT NOT NULL, note TEXT DEFAULT '', createdAt TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE contracts (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, plan TEXT NOT NULL, contact TEXT DEFAULT '',
    contractAmount REAL NOT NULL, startDate TEXT NOT NULL, expiryDate TEXT NOT NULL,
    note TEXT DEFAULT '', skus TEXT DEFAULT '[]', status TEXT DEFAULT 'active', lostAt TEXT,
    createdAt TEXT NOT NULL DEFAULT (datetime('now')), customerId TEXT DEFAULT ''
  );
  CREATE TABLE prospects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, stage TEXT NOT NULL, contact TEXT DEFAULT '',
    expectedAmount REAL NOT NULL, lastFollowUp TEXT, nextFollowUp TEXT, category TEXT DEFAULT 'new',
    contractId TEXT DEFAULT '', expiryDate TEXT, plan TEXT DEFAULT '', skus TEXT DEFAULT '[]',
    status TEXT DEFAULT 'active', lostAt TEXT, watchedAt TEXT,
    note TEXT DEFAULT '', createdAt TEXT NOT NULL DEFAULT (datetime('now')), customerId TEXT DEFAULT ''
  );
  CREATE TABLE notes (
    id TEXT PRIMARY KEY, customerType TEXT NOT NULL, customerId TEXT NOT NULL,
    content TEXT NOT NULL, createdAt TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE deals (
    id TEXT PRIMARY KEY, customer TEXT NOT NULL, type TEXT NOT NULL,
    amount REAL NOT NULL, date TEXT NOT NULL, createdAt TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE worklogs (id TEXT PRIMARY KEY, content TEXT NOT NULL, date TEXT NOT NULL, createdAt TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE materials (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, storedName TEXT NOT NULL, mime TEXT DEFAULT '',
    size INTEGER NOT NULL, ext TEXT DEFAULT '', note TEXT DEFAULT '', createdAt TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);
legacy.prepare(`INSERT INTO customers (id, name, contact) VALUES ('cust-old', '旧客户', '王总')`).run();
legacy.prepare(`INSERT INTO partners (id, name) VALUES ('partner-old', '旧合作伙伴')`).run();
legacy.prepare(`INSERT INTO contracts (id, name, plan, contact, contractAmount, startDate, expiryDate, skus, status, customerId) VALUES ('contract-won', '旧客户', '旗舰版', '王总', 100000, '2026-01-01', '2030-12-31', '["旗舰版"]', 'active', 'cust-old')`).run();
legacy.prepare(`INSERT INTO contracts (id, name, plan, contact, contractAmount, startDate, expiryDate, skus, status, customerId) VALUES ('contract-lost', '旧客户', '专业版', '王总', 50000, '2025-01-01', '2028-12-31', '["专业版"]', 'lost', 'cust-old')`).run();
legacy.prepare(`INSERT INTO prospects (id, name, stage, contact, expectedAmount, category, contractId, plan, skus, status, customerId) VALUES ('prospect-new', '旧客户', 'demo', '王总', 80000, 'new', '', '旗舰版', '["旗舰版"]', 'active', 'cust-old')`).run();
legacy.prepare(`INSERT INTO prospects (id, name, stage, contact, expectedAmount, category, contractId, plan, skus, status, customerId) VALUES ('prospect-renew', '旧客户', 'negotiation', '王总', 100000, 'renew', 'contract-won', '旗舰版', '["旗舰版"]', 'active', 'cust-old')`).run();
legacy.prepare(`INSERT INTO notes (id, customerType, customerId, content) VALUES ('note-legacy-role', 'prospect', 'prospect-new', '旧角色备注')`).run();
legacy.prepare(`INSERT INTO notes (id, customerType, customerId, content) VALUES ('note-legacy-customer', 'customer', 'cust-old', '旧客户备注')`).run();
legacy.prepare(`INSERT INTO deals (id, customer, type, amount, date) VALUES ('deal-legacy', '旧客户', 'new', 100000, '2026-01-01')`).run();
legacy.close();

process.env.SMB_DB_FILE = dbFile;
const dbModule = await import('./db.js');
const { db } = dbModule;
const { startServer } = await import('./index.js');

assert.equal(db.prepare(`SELECT COUNT(*) AS c FROM projects`).get().c, 4);
assert.equal(db.prepare(`SELECT COUNT(*) AS c FROM projects WHERE status = 'won'`).get().c, 1);
assert.equal(db.prepare(`SELECT COUNT(*) AS c FROM projects WHERE status = 'lost'`).get().c, 1);
assert.equal(db.prepare(`SELECT COUNT(*) AS c FROM projects WHERE status = 'active'`).get().c, 2);
assert.equal(
  db.prepare(`SELECT sourceProjectId FROM projects WHERE id = 'prospect-renew'`).get().sourceProjectId,
  'contract-won'
);
assert.equal(
  db.prepare(`SELECT customerType FROM notes WHERE id = 'note-legacy-role'`).get().customerType,
  'customer'
);
assert.equal(db.prepare(`SELECT projectId FROM notes WHERE id = 'note-legacy-role'`).get().projectId, null);
assert.equal(db.prepare(`SELECT customerId FROM deals WHERE id = 'deal-legacy'`).get().customerId, 'cust-old');

const server = startServer(0);
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}/api`;

async function request(pathname, options = {}) {
  const res = await fetch(base + pathname, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}
const post = (pathname, body = {}) => request(pathname, { method: 'POST', body: JSON.stringify(body) });
const put = (pathname, body = {}) => request(pathname, { method: 'PUT', body: JSON.stringify(body) });
const del = (pathname) => request(pathname, { method: 'DELETE' });

const customer = await post('/customers', { id: 'cust-a', name: '多项目客户', contact: '李总' });
assert.equal(customer.status, 201);
const partner = await post('/partners', { id: 'partner-a', name: '合作伙伴 A' });
assert.equal(partner.status, 201);

const project1 = await post('/projects', {
  id: 'proj-1',
  name: '项目一',
  customerId: 'cust-a',
  partnerId: 'partner-a',
  category: 'new',
  expectedAmount: 120000,
  skus: ['旗舰版'],
  lastFollowUp: '2026-01-01',
});
assert.equal(project1.status, 201, JSON.stringify(project1.body));
const project2 = await post('/projects', {
  id: 'proj-2',
  name: '项目二',
  customerId: 'cust-a',
  partnerId: 'partner-a',
  category: 'new',
  expectedAmount: 80000,
  skus: ['专业版'],
  lastFollowUp: '2026-02-01',
});
assert.equal(project2.status, 201);

let projects = (await request(`/projects?customerId=cust-a`)).body;
assert.equal(projects.length, 2);
assert.equal(projects[0].customerName, '多项目客户');
assert.equal(projects[0].partnerName, '合作伙伴 A');

const tokenProject = await post('/projects', {
  id: 'proj-token',
  name: 'TokenLab Credits 项目',
  customerId: 'cust-a',
  category: 'new',
  expectedAmount: 100,
  skus: ['TokenLab Credits'],
});
assert.equal(tokenProject.status, 201, JSON.stringify(tokenProject.body));
const tokenWin = await post('/projects/proj-token/win', {
  contractAmount: 100,
  startDate: '2026-12-01',
  skus: ['TokenLab Credits'],
});
assert.equal(tokenWin.status, 200, JSON.stringify(tokenWin.body));
assert.equal(tokenWin.body.project.startDate, '2026-12-01');
assert.equal(tokenWin.body.project.expiryDate, null);
assert.equal(tokenWin.body.project.paymentMethod, 'once');
assert.deepEqual(tokenWin.body.project.paymentPlan, { mode: null, count: 0, amounts: [] });
assert.equal((await post('/projects/proj-token/renew', {})).status, 409);

const mixedProject = await post('/projects', {
  id: 'proj-token-mixed',
  name: 'TokenLab 混普通订阅项目',
  customerId: 'cust-a',
  category: 'new',
  expectedAmount: 10000,
  skus: ['TokenLab Credits', '旗舰版'],
});
assert.equal(mixedProject.status, 201, JSON.stringify(mixedProject.body));
assert.equal((await post('/projects/proj-token-mixed/win', {
  contractAmount: 10000,
  startDate: '2026-12-01',
  skus: ['TokenLab Credits', '旗舰版'],
})).status, 400);
const mixedWin = await post('/projects/proj-token-mixed/win', {
  contractAmount: 10000,
  startDate: '2026-12-01',
  expiryDate: '2027-11-30',
  skus: ['TokenLab Credits', '旗舰版'],
});
assert.equal(mixedWin.status, 200, JSON.stringify(mixedWin.body));
assert.equal(mixedWin.body.project.expiryDate, '2027-11-30');

const won1 = await post('/projects/proj-1/win', {
  contractAmount: 125000,
  startDate: '2026-11-01',
  expiryDate: '2027-10-31',
  skus: ['旗舰版'],
});
assert.equal(won1.status, 200, JSON.stringify(won1.body));
assert.equal(won1.body.project.status, 'won');
const wonAgain = await post('/projects/proj-1/win', {
  contractAmount: 125000,
  startDate: '2026-11-01',
  expiryDate: '2027-10-31',
  skus: ['旗舰版'],
});
assert.equal(wonAgain.status, 200);
assert.equal(db.prepare(`SELECT COUNT(*) AS c FROM deals WHERE projectId = 'proj-1'`).get().c, 1);
assert.equal((await request(`/projects?customerId=cust-a&status=active`)).body.length, 1);


// 订阅年限：默认 1 年，一次性订阅多年时订阅类 SKU 按年限放大，PS 人天服务不乘年限
const multiProject = await post('/projects', {
  id: 'proj-multi',
  name: '三年订阅项目',
  customerId: 'cust-a',
  category: 'new',
  skus: ['专业版', 'PS人天服务'],
  skuQty: { 专业版: 2, PS人天服务: 1 },
  skuPrice: { 专业版: 2399, PS人天服务: 12000 },
  skuDiscount: { 专业版: 100, PS人天服务: 100 },
  startDate: '2026-01-01',
  expiryDate: '2028-12-31',
});
assert.equal(multiProject.status, 201, JSON.stringify(multiProject.body));
assert.equal(multiProject.body.expectedAmount, 4798 + 12000);
const multiWin = await post('/projects/proj-multi/win', {
  startDate: '2026-01-01',
  expiryDate: '2028-12-31',
  skus: ['专业版', 'PS人天服务'],
  skuQty: { 专业版: 2, PS人天服务: 1 },
  skuPrice: { 专业版: 2399, PS人天服务: 12000 },
  skuDiscount: { 专业版: 100, PS人天服务: 100 },
  paymentMethod: 'installment',
});
assert.equal(multiWin.status, 200, JSON.stringify(multiWin.body));
assert.equal(multiWin.body.project.contractAmount, 2399 * 2 * 3 + 12000);
assert.equal(db.prepare(`SELECT amount FROM deals WHERE projectId = 'proj-multi'`).get().amount, 2399 * 2 * 3 + 12000);
assert.equal(db.prepare(`SELECT paymentMethod FROM projects WHERE id = 'proj-multi'`).get().paymentMethod, 'installment');
// 一次性订阅多年 + 分批付款：默认逐年均分，3 年 3 批
assert.deepEqual(multiWin.body.project.paymentPlan, {
  mode: 'yearly',
  count: 3,
  amounts: [8798, 8798, 8798],
});
const multiEdit = await put('/projects/proj-multi', {
  startDate: '2026-01-01',
  expiryDate: '2027-12-31',
});
assert.equal(multiEdit.status, 200, JSON.stringify(multiEdit.body));
assert.equal(multiEdit.body.contractAmount, 2399 * 2 * 2 + 12000);
// 改成 2 年后年期变了，逐年均分自动重算为 2 批
assert.deepEqual(multiEdit.body.paymentPlan, {
  mode: 'yearly',
  count: 2,
  amounts: [10798, 10798],
});
// 手动分批：各批合计必须等于成交金额
const badPlan = await put('/projects/proj-multi', {
  paymentPlan: { mode: 'custom', count: 2, amounts: [1000, 1000] },
});
assert.equal(badPlan.status, 400);
const badCount = await put('/projects/proj-multi', {
  paymentPlan: { mode: 'custom', count: 3, amounts: [10000, 11596] },
});
assert.equal(badCount.status, 400);
const customPlan = await put('/projects/proj-multi', {
  paymentPlan: { mode: 'custom', count: 2, amounts: [10000, 11596] },
});
assert.equal(customPlan.status, 200, JSON.stringify(customPlan.body));
assert.deepEqual(customPlan.body.paymentPlan, {
  mode: 'custom',
  count: 2,
  amounts: [10000, 11596],
});
// 改回一次性付款：批次明细清空
const oncePlan = await put('/projects/proj-multi', { paymentMethod: 'once' });
assert.equal(oncePlan.status, 200, JSON.stringify(oncePlan.body));
assert.equal(oncePlan.body.paymentMethod, 'once');
assert.deepEqual(oncePlan.body.paymentPlan, { mode: null, count: 0, amounts: [] });

// 非多年项目的手动分批（单年项目 2 批）
const singleCustom = await put('/projects/proj-1', {
  paymentMethod: 'installment',
  paymentPlan: { mode: 'custom', count: 2, amounts: [62500, 62500] },
});
assert.equal(singleCustom.status, 200, JSON.stringify(singleCustom.body));
assert.deepEqual(singleCustom.body.paymentPlan, { mode: 'custom', count: 2, amounts: [62500, 62500] });
const singleMismatch = await put('/projects/proj-1', {
  paymentPlan: { mode: 'custom', count: 2, amounts: [60000, 60000] },
});
assert.equal(singleMismatch.status, 400);

// ---- 回款进度 ----
const now = new Date();
const p2 = (n) => String(n).padStart(2, '0');
const todayStr = `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())}`;
const afterYearsMinusDay = (dateStr, years) => {
  const [y, m, d] = dateStr.split('-').map(Number);
  const t = new Date(y + years, m - 1, d - 1);
  return `${t.getFullYear()}-${p2(t.getMonth() + 1)}-${p2(t.getDate())}`;
};

let receivableRows = (await request('/receivables')).body;
const proj1Rows = receivableRows.filter((r) => r.projectId === 'proj-1');
assert.equal(proj1Rows.length, 2);
assert.deepEqual(proj1Rows.map((r) => r.batchLabel), ['第 1 批', '第 2 批']);
assert.ok(proj1Rows.every((r) => r.amount === 62500 && r.invoiced === false));
const tokenRow = receivableRows.find((r) => r.projectId === 'proj-token');
assert.ok(tokenRow);
assert.equal(tokenRow.batchLabel, '一次性付款');
assert.equal(tokenRow.amount, 100);
// 是否开票：未开票 -> 已开票，记录开票日期
const markInvoiced = await put(`/receivables/${proj1Rows[0].id}`, { invoiced: true });
assert.equal(markInvoiced.status, 200, JSON.stringify(markInvoiced.body));
assert.equal(markInvoiced.body.invoiced, true);
assert.equal(markInvoiced.body.invoicedAt, todayStr);
// 已回款：删除记录，不再出现在列表；之后编辑项目也不会重建已回款批次
assert.equal((await del(`/receivables/${proj1Rows[0].id}`)).status, 200);
receivableRows = (await request('/receivables')).body;
assert.equal(receivableRows.filter((r) => r.projectId === 'proj-1').length, 1);
await put('/projects/proj-1', { contact: '李总' });
receivableRows = (await request('/receivables')).body;
assert.equal(receivableRows.filter((r) => r.projectId === 'proj-1').length, 1);

// 一次性订阅多年 + 逐年付款：按年拆 3 批，只展示已到应开票日的年份
const yearlyProject = await post('/projects', {
  id: 'proj-yearly',
  name: '多年逐年付款项目',
  customerId: 'cust-a',
  category: 'new',
  expectedAmount: 7197,
  skus: ['专业版'],
  skuQty: { 专业版: 1 },
  skuPrice: { 专业版: 2399 },
  skuDiscount: { 专业版: 100 },
});
assert.equal(yearlyProject.status, 201, JSON.stringify(yearlyProject.body));
const yearlyWin = await post('/projects/proj-yearly/win', {
  startDate: todayStr,
  expiryDate: afterYearsMinusDay(todayStr, 3),
  skus: ['专业版'],
  skuQty: { 专业版: 1 },
  skuPrice: { 专业版: 2399 },
  skuDiscount: { 专业版: 100 },
  paymentMethod: 'installment',
});
assert.equal(yearlyWin.status, 200, JSON.stringify(yearlyWin.body));
assert.equal(yearlyWin.body.project.contractAmount, 7197);
assert.deepEqual(yearlyWin.body.project.paymentPlan, { mode: 'yearly', count: 3, amounts: [2399, 2399, 2399] });
assert.equal(db.prepare(`SELECT COUNT(*) AS c FROM receivables WHERE projectId = 'proj-yearly'`).get().c, 3);
const yearlyRows = (await request('/receivables')).body.filter((r) => r.projectId === 'proj-yearly');
assert.equal(yearlyRows.length, 1);
assert.equal(yearlyRows[0].batchLabel, '第 1 年');
assert.equal(yearlyRows[0].amount, 2399);
assert.equal(yearlyRows[0].dueDate, todayStr);

// 跟进中的项目也能选付款方式：分批金额按预计金额校验，赢单后保留
const activePay = await post('/projects', {
  id: 'proj-active-pay',
  name: '跟进中分批付款项目',
  customerId: 'cust-a',
  category: 'new',
  expectedAmount: 30000,
  skus: ['专业版'],
  paymentMethod: 'installment',
  paymentPlan: { mode: 'custom', count: 2, amounts: [10000, 20000] },
});
assert.equal(activePay.status, 201, JSON.stringify(activePay.body));
assert.equal(activePay.body.paymentMethod, 'installment');
assert.deepEqual(activePay.body.paymentPlan, { mode: 'custom', count: 2, amounts: [10000, 20000] });
const activeBadPlan = await put('/projects/proj-active-pay', {
  paymentPlan: { mode: 'custom', count: 2, amounts: [10000, 10000] },
});
assert.equal(activeBadPlan.status, 400);
const activePayWin = await post('/projects/proj-active-pay/win', {
  startDate: '2027-01-01',
  expiryDate: '2027-12-31',
  skus: ['专业版'],
  skuQty: { 专业版: 1 },
  skuPrice: { 专业版: 30000 },
  skuDiscount: { 专业版: 100 },
});
assert.equal(activePayWin.status, 200, JSON.stringify(activePayWin.body));
assert.equal(activePayWin.body.project.paymentMethod, 'installment');
assert.deepEqual(activePayWin.body.project.paymentPlan, { mode: 'custom', count: 2, amounts: [10000, 20000] });

const renewal = await post('/projects/proj-1/renew', { name: '项目一续约', expectedAmount: 125000 });
assert.equal(renewal.status, 201, JSON.stringify(renewal.body));
assert.equal(renewal.body.category, 'renew');
assert.equal(renewal.body.sourceProjectId, 'proj-1');
const duplicateRenewal = await post('/projects/proj-1/renew', {});
assert.equal(duplicateRenewal.status, 409);

const note = await post('/notes', {
  id: 'note-project-2',
  customerType: 'customer',
  customerId: 'cust-a',
  projectId: 'proj-2',
  content: '项目二今天完成方案演示',
});
assert.equal(note.status, 201);
const project2AfterNote = (await request('/projects/proj-2')).body;
assert.notEqual(project2AfterNote.lastFollowUp, '2026-02-01');
const project1AfterNote = (await request('/projects/proj-1')).body;
assert.equal(project1AfterNote.lastFollowUp, '2026-01-01');

const customerNote = await post('/notes', {
  id: 'note-customer-level',
  customerType: 'customer',
  customerId: 'cust-a',
  content: '客户级备注，不应改变项目跟进日',
});
assert.equal(customerNote.status, 201);
assert.equal((await request('/projects/proj-2')).body.lastFollowUp, project2AfterNote.lastFollowUp);
const aggregate = (await request('/notes?customerType=customer&customerId=cust-a')).body;
assert.ok(aggregate.some((row) => row.id === 'note-project-2' && row.projectName === '项目二'));

assert.equal((await post('/projects/proj-2/watch')).body.status, 'watching');
assert.equal((await request('/projects/proj-1')).body.status, 'won');
assert.equal((await post('/projects/proj-2/restore')).body.status, 'active');
assert.equal((await post('/projects/proj-2/lost')).body.status, 'lost');
assert.equal((await request('/projects/proj-1')).body.status, 'won');
assert.equal((await post('/projects/proj-2/restore')).body.status, 'active');

const customerList = (await request('/customers')).body;
const multi = customerList.find((row) => row.id === 'cust-a');
assert.equal(multi.activeProjectCount, 2);
assert.equal(multi.signedProjectCount, 6);

assert.equal((await del('/partners/partner-a')).status, 200);
assert.equal((await request('/projects/proj-2')).body.partnerId, null);
assert.equal((await del('/customers/cust-a')).status, 409);
assert.equal((await del('/projects/proj-1')).status, 409);

const sync1 = await post('/sync/renewals');
const sync2 = await post('/sync/renewals');
assert.equal(sync1.status, 200);
assert.equal(sync2.status, 200);
assert.equal(sync2.body.created, 0);
assert.equal(db.prepare(`SELECT COUNT(*) AS c FROM projects WHERE sourceProjectId = 'proj-1'`).get().c, 1);

// 模拟历史 TokenLab 项目误存过到期时间，重启后应只清到期、保留开始时间。
db.prepare(`UPDATE projects SET expiryDate = '2027-11-30' WHERE id = 'proj-token'`).run();
server.close();
db.close();

const child = spawnSync(
  process.execPath,
  [
    '--input-type=module',
    '-e',
    `const m=await import('./db.js'); const rows=m.db.prepare(\"select name from sqlite_master where type='table'\").all().map(r=>r.name); const token=m.db.prepare(\"select startDate, expiryDate from projects where id='proj-token'\").get(); console.log(JSON.stringify({tables:rows, projects:m.db.prepare('select count(*) c from projects').get().c, legacy:m.db.prepare(\"select count(*) c from sqlite_master where type='table' and name in ('contracts','prospects')\").get().c, token})); m.db.close();`,
  ],
  { cwd: path.join(process.cwd(), 'server'), env: { ...process.env, SMB_DB_FILE: dbFile }, encoding: 'utf8' }
);
assert.equal(child.status, 0, child.stderr);
const restart = JSON.parse(child.stdout.trim().split('\n').at(-1));
assert.equal(restart.projects, 12);
assert.equal(restart.legacy, 0);
assert.deepEqual(restart.token, { startDate: '2026-12-01', expiryDate: null });
assert.ok(restart.tables.includes('legacy_contracts'));
assert.ok(restart.tables.includes('legacy_prospects'));

console.log(
  JSON.stringify(
    {
      ok: true,
      migrated: { contracts: 2, prospects: 2, projects: 4 },
      api: {
        multiProject: true,
        isolatedWin: true,
        isolatedNotes: true,
        isolatedWatchLostRestore: true,
        idempotentWin: true,
        idempotentRenewalSync: true,
        partnerSetNull: true,
        protectedCustomerDelete: true,
      },
      restart,
      dbFile,
    },
    null,
    2
  )
);

fs.rmSync(dir, { recursive: true, force: true });
