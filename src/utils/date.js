const WEEK_CN = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

export function parseDate(dateStr) {
  return new Date(`${dateStr}T00:00:00`);
}

export function todayStr() {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

export function formatDate(dateStr) {
  if (!dateStr) return '—';
  const d = parseDate(dateStr);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

export function formatCnDate(dateStr) {
  const d = parseDate(dateStr);
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${WEEK_CN[d.getDay()]}`;
}

export function daysUntil(dateStr) {
  if (!dateStr) return null;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const d = parseDate(dateStr);
  return Math.round((d - today) / 86400000);
}

export function monthOf(dateStr) {
  const d = parseDate(dateStr);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

/**
 * 判断某个日期（YYYY-MM-DD）是否属于「本周」（周一 ~ 周日）。
 * 用于「今日工作记录」只展示本周内容，把更早的历史记录隐藏起来。
 * 周起始按中国习惯取周一（getDay() 0=周日）。
 */
export function isInCurrentWeek(dateStr) {
  if (!dateStr) return false;
  const d = parseDate(dateStr);
  const now = new Date();
  // 本周一：周日(0) 往前退 6 天，其余到周一（1 - weekday）
  const mondayOffset = now.getDay() === 0 ? -6 : 1 - now.getDay();
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() + mondayOffset);
  monday.setHours(0, 0, 0, 0);
  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);
  sunday.setHours(23, 59, 59, 999);
  return d >= monday && d <= sunday;
}

/**
 * 订阅周期：开始时间 + N 年 − 1 天得到到期时间（默认 1 年）。
 * 例如开始 2026-08-14、1 年 → 到期 2027-08-13；3 年 → 到期 2029-08-13。
 */
export function termExpiry(dateStr, years = 1) {
  if (!dateStr) return '';
  const n = Math.max(1, Math.round(Number(years) || 1));
  const d = parseDate(dateStr);
  const next = new Date(d.getFullYear() + n, d.getMonth(), d.getDate() - 1);
  const m = String(next.getMonth() + 1).padStart(2, '0');
  const day = String(next.getDate()).padStart(2, '0');
  return `${next.getFullYear()}-${m}-${day}`;
}

/**
 * 订阅周期反向联动：到期时间 − N 年 + 1 天得到开始时间，与 termExpiry 互为逆运算。
 * 例如到期 2027-08-25、1 年 → 开始 2026-08-26。
 */
export function termStart(expiryStr, years = 1) {
  if (!expiryStr) return '';
  const n = Math.max(1, Math.round(Number(years) || 1));
  const d = parseDate(expiryStr);
  const prev = new Date(d.getFullYear() - n, d.getMonth(), d.getDate() + 1);
  const m = String(prev.getMonth() + 1).padStart(2, '0');
  const day = String(prev.getDate()).padStart(2, '0');
  return `${prev.getFullYear()}-${m}-${day}`;
}

/** 兼容旧调用：默认 1 年 */
export function oneYearFrom(dateStr) {
  return termExpiry(dateStr, 1);
}

export function oneYearBefore(dateStr) {
  return termStart(dateStr, 1);
}

/**
 * 由起止日期反推订阅年限（整数年，至少 1 年）。
 * 优先精确匹配「开始 + N 年 − 1 天」；手动挑的日期不完全对齐时按天数估算并四舍五入。
 */
export function termYearsBetween(startStr, expiryStr) {
  if (!startStr || !expiryStr) return 1;
  for (let n = 1; n <= 50; n += 1) {
    if (termExpiry(startStr, n) === expiryStr) return n;
  }
  const days = Math.round((parseDate(expiryStr) - parseDate(startStr)) / 86400000) + 1;
  if (!Number.isFinite(days) || days <= 0) return 1;
  return Math.min(50, Math.max(1, Math.round(days / 365.2425)));
}

/**
 * 续约：以当前到期时间为基准，订阅开始时间顺延为到期日次日，
 * 订阅到期时间按年限自动延长（默认 1 年，与新开始时间保持「N 年 − 一天」）。
 */
export function renewFrom(expiryDate, years = 1) {
  if (!expiryDate) return { startDate: '', expiryDate: '' };
  const d = parseDate(expiryDate);
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1);
  const m = String(start.getMonth() + 1).padStart(2, '0');
  const day = String(start.getDate()).padStart(2, '0');
  const startDate = `${start.getFullYear()}-${m}-${day}`;
  return { startDate, expiryDate: termExpiry(startDate, years) };
}

/**
 * 把后端备注时间（SQLite datetime('now') 返回的 UTC 时间，形如 'YYYY-MM-DD HH:MM:SS'）
 * 换算成本地时区，显示为 'YYYY-MM-DD HH:MM'。
 * 直接用 createdAt.slice(0,16) 会把 UTC 当作本地时间，导致比本地慢 8 小时。
 */
export function formatNoteTime(createdAt) {
  if (!createdAt) return '';
  const d = new Date(`${createdAt.replace(' ', 'T')}Z`);
  if (Number.isNaN(d.getTime())) return createdAt.slice(0, 16);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const h = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day} ${h}:${min}`;
}

/**
 * 备注时间线「上方」显示的日期：仅取本地日期（YYYY-MM-DD）。
 * 具体时间点（[HH:MM]）由后端写入新添记录内容的前面，上方不再重复显示时间。
 */
export function formatNoteDate(createdAt) {
  if (!createdAt) return '';
  return formatNoteTime(createdAt).slice(0, 10);
}
