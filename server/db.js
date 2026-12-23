import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.TZ = 'Asia/Shanghai';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = process.env.SMB_DB_FILE ? path.resolve(process.env.SMB_DB_FILE) : path.join(DATA_DIR, 'smb.db');

fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });

export function toUtf8(name) {
  if (!name) return name;
  const decoded = Buffer.from(String(name), 'latin1').toString('utf8');
  return decoded.includes('\uFFFD') ? String(name) : decoded;
}

export function normalizeCustomerName(name) {
  return String(name ?? '').trim().replace(/\s+/g, ' ');
}

const uid = () => Date.now().toString(36) + crypto.randomUUID().replace(/-/g, '').slice(0, 8);

function parseSkus(row) {
  const raw = row?.skus;
  if (Array.isArray(raw)) return raw.filter(Boolean);
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const list = JSON.parse(raw);
      if (Array.isArray(list)) return list.filter(Boolean);
    } catch {
      if (raw.trim()) return [raw.trim()];
    }
  }
  return row?.plan ? [row.plan] : [];
}

export const db = new Database(DB_FILE);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

db.exec(`
  CREATE TABLE IF NOT EXISTS customers (
    id        TEXT PRIMARY KEY,
    name      TEXT NOT NULL,
    contact   TEXT DEFAULT '',
    createdAt TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS partners (
    id        TEXT PRIMARY KEY,
    name      TEXT NOT NULL,
    note      TEXT DEFAULT '',
    createdAt TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS projects (
    id             TEXT PRIMARY KEY,
    name           TEXT NOT NULL,
    customerId     TEXT NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
    partnerId      TEXT REFERENCES partners(id) ON DELETE SET NULL,
    category       TEXT,
    status         TEXT NOT NULL DEFAULT 'active',
    contact        TEXT DEFAULT '',
    expectedAmount REAL NOT NULL DEFAULT 0,
    contractAmount REAL,
    skus           TEXT NOT NULL DEFAULT '[]',
    lastFollowUp   TEXT,
    nextFollowUp   TEXT,
    startDate      TEXT,
    expiryDate     TEXT,
    paymentMethod  TEXT NOT NULL DEFAULT 'once',
    paymentPlan    TEXT NOT NULL DEFAULT '{}',
    sourceProjectId TEXT REFERENCES projects(id) ON DELETE SET NULL,
    lostAt         TEXT,
    watchedAt      TEXT,
    createdAt      TEXT NOT NULL DEFAULT (datetime('now')),
    closedAt       TEXT,
    CHECK (category IS NULL OR category IN ('new', 'renew')),
    CHECK (status IN ('active', 'watching', 'won', 'lost'))
  );

  CREATE TABLE IF NOT EXISTS receivables (
    id         TEXT PRIMARY KEY,
    projectId  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    customerId TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    batchNo    INTEGER NOT NULL DEFAULT 1,
    batchLabel TEXT NOT NULL DEFAULT '',
    amount     REAL NOT NULL DEFAULT 0,
    dueDate    TEXT NOT NULL,
    invoiced   INTEGER NOT NULL DEFAULT 0,
    invoicedAt TEXT,
    createdAt  TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS deals (
    id         TEXT PRIMARY KEY,
    customer   TEXT NOT NULL,
    type       TEXT NOT NULL,
    amount     REAL NOT NULL,
    date       TEXT NOT NULL,
    createdAt  TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS materials (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    storedName TEXT NOT NULL,
    mime       TEXT DEFAULT '',
    size       INTEGER NOT NULL,
    ext        TEXT DEFAULT '',
    note       TEXT DEFAULT '',
    createdAt  TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS notes (
    id           TEXT PRIMARY KEY,
    customerType TEXT NOT NULL,
    customerId   TEXT NOT NULL,
    content      TEXT NOT NULL,
    createdAt    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS worklogs (
    id        TEXT PRIMARY KEY,
    content   TEXT NOT NULL,
    date      TEXT NOT NULL,
    createdAt TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS schema_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS _migration_map (
    sourceType TEXT NOT NULL,
    sourceId   TEXT NOT NULL,
    projectId  TEXT,
    customerId TEXT,
    PRIMARY KEY (sourceType, sourceId)
  );

  CREATE INDEX IF NOT EXISTS idx_notes_customer ON notes(customerType, customerId);
  CREATE INDEX IF NOT EXISTS idx_projects_customer ON projects(customerId);
  CREATE INDEX IF NOT EXISTS idx_projects_partner ON projects(partnerId);
  CREATE INDEX IF NOT EXISTS idx_projects_status ON projects(status);
  CREATE INDEX IF NOT EXISTS idx_projects_category ON projects(category);
  CREATE INDEX IF NOT EXISTS idx_projects_expiry ON projects(expiryDate);
  CREATE INDEX IF NOT EXISTS idx_projects_source ON projects(sourceProjectId);
  CREATE INDEX IF NOT EXISTS idx_receivables_project ON receivables(projectId);
  CREATE INDEX IF NOT EXISTS idx_receivables_due ON receivables(dueDate);
`);

function columnsOf(table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
}

function tableExists(table) {
  return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table);
}

function ensureColumn(table, name, definition) {
  if (!tableExists(table)) return;
  if (!columnsOf(table).includes(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
}

ensureColumn('notes', 'projectId', 'TEXT');
ensureColumn('deals', 'projectId', 'TEXT');
ensureColumn('deals', 'customerId', 'TEXT');
// 每条 SKU 各自的个数（JSON，键为 SKU 名）；项目整体数量由各条 SKU 汇总得出，不再单独存
ensureColumn('projects', 'skuQty', "TEXT NOT NULL DEFAULT '{}'");
// 每条 SKU 的实际单价与折扣（JSON，键为 SKU 名）；标准价写死在前端常量里，不落库
ensureColumn('projects', 'skuPrice', "TEXT NOT NULL DEFAULT '{}'");
ensureColumn('projects', 'skuDiscount', "TEXT NOT NULL DEFAULT '{}'");
// 付款方式：once 一次性付款 / installment 分批付款；批次明细存 JSON（mode: yearly|custom, count, amounts）
ensureColumn('projects', 'paymentMethod', "TEXT NOT NULL DEFAULT 'once'");
ensureColumn('projects', 'paymentPlan', "TEXT NOT NULL DEFAULT '{}'");
// 回款进度：receivableKey 记录当前回款批次签名（变了才重建 receivables），
// receivableSettled 记录已点「已回款」的批次 key，避免编辑已签项目时把已回款的批次又建回来
ensureColumn('projects', 'receivableKey', "TEXT NOT NULL DEFAULT ''");
ensureColumn('projects', 'receivableSettled', "TEXT NOT NULL DEFAULT '[]'");
// 历史字段清理：projects.quantity 已废弃（数量只存在 skuQty 里），老库启动时顺手删掉
if (tableExists('projects') && columnsOf('projects').includes('quantity')) {
  try {
    db.exec('ALTER TABLE projects DROP COLUMN quantity');
  } catch (err) {
    console.warn('未能删除历史字段 projects.quantity：', err.message);
  }
}
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_notes_project ON notes(projectId);
  CREATE INDEX IF NOT EXISTS idx_deals_project ON deals(projectId);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_deals_project_unique
    ON deals(projectId) WHERE projectId IS NOT NULL AND projectId != '';
`);

function findOrCreateCustomer(name, contact = '') {
  const clean = normalizeCustomerName(name);
  if (!clean) throw new Error('客户名称不能为空');
  const existing = db.prepare(`SELECT * FROM customers WHERE name = ? ORDER BY createdAt ASC LIMIT 1`).get(clean);
  if (existing) {
    if (!existing.contact && contact) db.prepare(`UPDATE customers SET contact = ? WHERE id = ?`).run(contact, existing.id);
    return existing.id;
  }
  const id = uid();
  db.prepare(`INSERT INTO customers (id, name, contact) VALUES (?, ?, ?)`).run(id, clean, contact || '');
  return id;
}

function mergeDuplicateCustomers() {
  const rows = db.prepare(`SELECT id, name, contact, createdAt FROM customers ORDER BY createdAt ASC, id ASC`).all();
  const groups = new Map();
  for (const row of rows) {
    const key = normalizeCustomerName(row.name);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  let merged = 0;
  for (const [name, list] of groups) {
    const keep = list[0];
    const contact = list.map((r) => r.contact).find(Boolean) || '';
    db.prepare(`UPDATE customers SET name = ?, contact = ? WHERE id = ?`).run(name, contact, keep.id);
    for (const dup of list.slice(1)) {
      db.prepare(`UPDATE notes SET customerId = ? WHERE customerType = 'customer' AND customerId = ?`).run(keep.id, dup.id);
      db.prepare(`UPDATE projects SET customerId = ? WHERE customerId = ?`).run(keep.id, dup.id);
      db.prepare(`UPDATE deals SET customerId = ? WHERE customerId = ?`).run(keep.id, dup.id);
      db.prepare(`UPDATE _migration_map SET customerId = ? WHERE customerId = ?`).run(keep.id, dup.id);
      db.prepare(`DELETE FROM customers WHERE id = ?`).run(dup.id);
      merged += 1;
    }
  }
  return merged;
}

mergeDuplicateCustomers();
try {
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_name ON customers(name)`);
} catch (err) {
  console.warn('⚠️ 客户名称唯一索引创建失败：', err.message);
}

function projectNameFor(customerName, category, status, expiryDate, sku) {
  const kind = status === 'won' ? '已签' : category === 'renew' ? '续约' : '新签';
  const tail = expiryDate ? ` ${String(expiryDate).slice(0, 7)}` : '';
  return `${customerName} · ${sku || 'GitLab'} · ${kind}${tail}`;
}

function mapLegacyId(sourceType, sourceId) {
  return db.prepare(`SELECT * FROM _migration_map WHERE sourceType = ? AND sourceId = ?`).get(sourceType, sourceId);
}

function insertMigratedProject({
  id,
  sourceType,
  sourceId,
  customerId,
  name,
  category,
  status,
  contact,
  expectedAmount,
  contractAmount,
  skus,
  lastFollowUp,
  startDate,
  expiryDate,
  sourceProjectId,
  lostAt,
  watchedAt,
  closedAt,
  createdAt,
}) {
  let projectId = id || uid();
  if (db.prepare(`SELECT 1 FROM projects WHERE id = ?`).get(projectId)) projectId = uid();
  db.prepare(`
    INSERT INTO projects (
      id, name, customerId, partnerId, category, status, contact,
      expectedAmount, contractAmount, skus, lastFollowUp,
      startDate, expiryDate, sourceProjectId, lostAt, watchedAt, createdAt, closedAt
    ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    projectId,
    name,
    customerId,
    category,
    status,
    contact || '',
    Number(expectedAmount) || 0,
    contractAmount == null || contractAmount === '' ? null : Number(contractAmount),
    JSON.stringify(skus || []),
    lastFollowUp || null,
    startDate || null,
    expiryDate || null,
    sourceProjectId || null,
    lostAt || null,
    watchedAt || null,
    createdAt || new Date().toISOString().slice(0, 19).replace('T', ' '),
    closedAt || null
  );
  db.prepare(`INSERT OR REPLACE INTO _migration_map (sourceType, sourceId, projectId, customerId) VALUES (?, ?, ?, ?)`).run(
    sourceType,
    sourceId,
    projectId,
    customerId
  );
  return projectId;
}

function migrateLegacyTables() {
  const hasContracts = tableExists('contracts');
  const hasProspects = tableExists('prospects');
  if (!hasContracts && !hasProspects) return { contracts: 0, prospects: 0 };

  let contracts = [];
  let prospects = [];
  if (hasContracts) {
    try {
      contracts = db.prepare(`SELECT * FROM contracts ORDER BY createdAt ASC, id ASC`).all();
    } catch (err) {
      console.warn('⚠️ 读取旧 contracts 失败，跳过该表：', err.message);
    }
  }
  if (hasProspects) {
    try {
      prospects = db.prepare(`SELECT * FROM prospects ORDER BY createdAt ASC, id ASC`).all();
    } catch (err) {
      console.warn('⚠️ 读取旧 prospects 失败，跳过该表：', err.message);
    }
  }

  for (const c of contracts) {
    if (mapLegacyId('contract', c.id)) continue;
    const customerId = c.customerId && db.prepare(`SELECT 1 FROM customers WHERE id = ?`).get(c.customerId)
      ? c.customerId
      : findOrCreateCustomer(c.name, c.contact);
    const skus = parseSkus(c);
    const wasLost = c.status === 'lost';
    const status = wasLost ? 'lost' : 'won';
    const category = wasLost ? 'renew' : null;
    insertMigratedProject({
      id: c.id,
      sourceType: 'contract',
      sourceId: c.id,
      customerId,
      name: projectNameFor(c.name, category, wasLost ? 'won' : status, c.expiryDate, skus[0]),
      category,
      status,
      contact: c.contact,
      expectedAmount: c.contractAmount,
      contractAmount: c.contractAmount,
      skus,
      startDate: c.startDate,
      expiryDate: c.expiryDate,
      lostAt: c.lostAt,
      closedAt: wasLost ? c.lostAt : null,
      createdAt: c.createdAt,
    });
  }

  for (const p of prospects) {
    if (mapLegacyId('prospect', p.id)) continue;
    const customerId = p.customerId && db.prepare(`SELECT 1 FROM customers WHERE id = ?`).get(p.customerId)
      ? p.customerId
      : findOrCreateCustomer(p.name, p.contact);
    const skus = parseSkus(p);
    const category = p.category === 'renew' ? 'renew' : 'new';
    const status = p.status === 'lost' ? 'lost' : p.status === 'watching' ? 'watching' : 'active';
    const source = p.contractId ? mapLegacyId('contract', p.contractId) : null;
    insertMigratedProject({
      id: p.id,
      sourceType: 'prospect',
      sourceId: p.id,
      customerId,
      name: projectNameFor(p.name, category, status, p.expiryDate, skus[0]),
      category,
      status,
      contact: p.contact,
      expectedAmount: p.expectedAmount,
      contractAmount: null,
      skus,
      lastFollowUp: p.lastFollowUp,
      expiryDate: p.expiryDate,
      sourceProjectId: source?.projectId,
      lostAt: p.lostAt,
      watchedAt: p.watchedAt,
      closedAt: status === 'lost' ? p.lostAt : null,
      createdAt: p.createdAt,
    });
  }

  if (hasContracts || hasProspects) {
    const roleNotes = db
      .prepare(`SELECT id, customerType, customerId FROM notes WHERE customerType IN ('contract', 'prospect')`)
      .all();
    for (const note of roleNotes) {
      const mapped = mapLegacyId(note.customerType, note.customerId);
      if (mapped?.customerId) {
        db.prepare(`UPDATE notes SET customerType = 'customer', customerId = ?, projectId = NULL WHERE id = ?`).run(
          mapped.customerId,
          note.id
        );
      }
    }
  }

  const deals = db.prepare(`SELECT id, customer, customerId FROM deals WHERE projectId IS NULL`).all();
  for (const deal of deals) {
    if (deal.customerId && db.prepare(`SELECT 1 FROM customers WHERE id = ?`).get(deal.customerId)) continue;
    const matches = db.prepare(`SELECT id FROM customers WHERE name = ?`).all(normalizeCustomerName(deal.customer));
    if (matches.length === 1) db.prepare(`UPDATE deals SET customerId = ? WHERE id = ?`).run(matches[0].id, deal.id);
  }

  for (const [source, target] of [
    ['contracts', 'legacy_contracts'],
    ['prospects', 'legacy_prospects'],
  ]) {
    if (!tableExists(source)) continue;
    if (!tableExists(target)) db.exec(`ALTER TABLE ${source} RENAME TO ${target}`);
  }

  return { contracts: contracts.length, prospects: prospects.length };
}

/**
 * 历史 deals 只有客户名 / customerId，没有 projectId（旧模型里成交是独立记的）。
 * 这里按「同客户 + 金额一致 + 该客户只有一个已签项目 + 该项目还没绑成交」做保守回填：
 * 四个条件缺一就不动，宁可留空也不猜错；幂等，每次启动跑一遍，已绑定的不会被重复处理。
 */
function backfillDealProjects() {
  const pending = db
    .prepare(`SELECT id, customerId, amount FROM deals WHERE (projectId IS NULL OR projectId = '') AND customerId IS NOT NULL AND customerId != ''`)
    .all();
  let filled = 0;
  for (const deal of pending) {
    const candidates = db
      .prepare(`SELECT id FROM projects WHERE status = 'won' AND customerId = ? AND contractAmount = ?`)
      .all(deal.customerId, deal.amount);
    if (candidates.length !== 1) continue;
    const target = candidates[0].id;
    if (db.prepare(`SELECT 1 FROM deals WHERE projectId = ?`).get(target)) continue;
    db.prepare(`UPDATE deals SET projectId = ? WHERE id = ?`).run(target, deal.id);
    filled += 1;
  }
  return filled;
}

const migrated = db.prepare(`SELECT value FROM schema_meta WHERE key = 'projects_migrated_v1'`).get();
if (!migrated) {
  const run = db.transaction(() => {
    const summary = migrateLegacyTables();
    db.prepare(`INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('projects_migrated_v1', ?)`).run(
      JSON.stringify({ ...summary, at: new Date().toISOString() })
    );
    return summary;
  });
  const summary = run();
  if (summary.contracts || summary.prospects) {
    console.log(`✅ 已迁移旧业务数据：合同 ${summary.contracts} 条、跟进 ${summary.prospects} 条 → projects`);
  }
}

const filledDeals = backfillDealProjects();
if (filledDeals) console.log(`✅ 已把 ${filledDeals} 条历史成交回填到对应已签项目`);

// 下次跟进字段已下线（2026-12-04），项目只保留上次跟进时间；存量 nextFollowUp 一并清成 NULL。幂等。
const clearedNextFollowUp = db
  .prepare(`UPDATE projects SET nextFollowUp = NULL WHERE nextFollowUp IS NOT NULL`)
  .run().changes;
if (clearedNextFollowUp) console.log(`✅ 已清理 ${clearedNextFollowUp} 条下线的下次跟进时间`);

/**
 * PS 人天服务是一次性交付的项目，不该带订阅期限。
 * 早期已签的 PS 项目存过订阅开始 / 到期，这里清成 NULL；只处理「全部 SKU 都是 PS 人天服务」的
 * 已签项目，混选了订阅类 SKU 的项目保持原样。幂等，每次启动跑一遍。
 */
function clearServiceSubscriptionDates() {
  const rows = db
    .prepare(
      `SELECT id, skus FROM projects
       WHERE status = 'won' AND skus LIKE '%PS人天服务%'
         AND (startDate IS NOT NULL OR expiryDate IS NOT NULL)`
    )
    .all();
  const update = db.prepare(`UPDATE projects SET startDate = NULL, expiryDate = NULL WHERE id = ?`);
  let cleared = 0;
  for (const row of rows) {
    const skus = parseSkus(row);
    if (!skus.length || !skus.every((sku) => sku === 'PS人天服务')) continue;
    update.run(row.id);
    cleared += 1;
  }
  return cleared;
}

const clearedServiceProjects = clearServiceSubscriptionDates();
if (clearedServiceProjects) {
  console.log(`✅ 已清理 ${clearedServiceProjects} 个 PS 人天服务项目的订阅期限`);
}

/**
 * TokenLab Credits 只保存订阅开始时间，不限定结束时间。
 * 清理纯 TokenLab Credits（可混 PS）项目早期写入的到期时间，保留开始时间；
 * 混入普通订阅 SKU 的项目不动。幂等，每次启动跑一遍。
 */
function clearOpenEndedExpiryDates() {
  const rows = db
    .prepare(
      `SELECT id, skus FROM projects
       WHERE skus LIKE '%TokenLab Credits%' AND expiryDate IS NOT NULL`
    )
    .all();
  const noExpirySkus = new Set(['PS人天服务', 'TokenLab Credits']);
  const update = db.prepare(`UPDATE projects SET expiryDate = NULL WHERE id = ?`);
  let cleared = 0;
  for (const row of rows) {
    const skus = parseSkus(row);
    if (!skus.includes('TokenLab Credits') || !skus.every((sku) => noExpirySkus.has(sku))) continue;
    update.run(row.id);
    cleared += 1;
  }
  return cleared;
}

const clearedOpenEndedProjects = clearOpenEndedExpiryDates();
if (clearedOpenEndedProjects) {
  console.log(`✅ 已清理 ${clearedOpenEndedProjects} 个 TokenLab Credits 项目的订阅到期时间`);
}
