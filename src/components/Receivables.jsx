import Badge from './Badge.jsx';
import ListTools from './ListTools.jsx';
import Pagination from './Pagination.jsx';
import Icon from './icons.jsx';
import useFitPaging from '../hooks/useFitPaging.js';
import { useViewport } from '../hooks/useViewportFit.js';
import { formatDate, todayStr } from '../utils/date.js';
import { formatMoney } from '../utils/format.js';

const FALLBACK_ROWS = 8;
const INVOICE_OVERDUE_DAYS = 30;

function daysBetween(fromStr, toStr) {
  if (!fromStr || !toStr) return 0;
  const from = new Date(`${fromStr}T00:00:00`);
  const to = new Date(`${toStr}T00:00:00`);
  const diff = Math.round((to - from) / 86400000);
  return Number.isFinite(diff) ? Math.max(0, diff) : 0;
}

function InvoicedCell({ item, today }) {
  if (item.invoiced) {
    const used = daysBetween(item.dueDate, item.invoicedAt || today);
    return <Badge tone={used > INVOICE_OVERDUE_DAYS ? 'warn' : 'ok'}>开票用时 {used} 天</Badge>;
  }
  const waiting = daysBetween(item.dueDate, today);
  if (waiting > INVOICE_OVERDUE_DAYS) {
    return <Badge tone="danger">已等 {waiting} 天 · 超过 {INVOICE_OVERDUE_DAYS} 天</Badge>;
  }
  return <span className="invoice-wait">{waiting === 0 ? '当日' : `${waiting} 天`}</span>;
}

export default function Receivables({ items, onView, onCustomer, onInvoiceChange, onMarkPaid }) {
  const viewport = useViewport();
  const today = todayStr();
  const sorted = [...items].sort(
    (a, b) => (a.dueDate || '').localeCompare(b.dueDate || '') || (a.batchNo || 0) - (b.batchNo || 0)
  );
  const {
    panelRef,
    scrollRef,
    maxHeight,
    dense,
    setDense,
    perPage,
    setPerPage,
    autoRows,
    pageSize,
    page,
    setPage,
    slicePage,
  } = useFitPaging({ count: sorted.length, viewportHeight: viewport.height, fallbackRows: FALLBACK_ROWS });
  const paged = slicePage(sorted);
  const totalAmount = sorted.reduce((sum, item) => sum + (Number(item.amount) || 0), 0);
  const uninvoiced = sorted.filter((item) => !item.invoiced).length;
  const overdue = sorted.filter(
    (item) => !item.invoiced && daysBetween(item.dueDate, today) > INVOICE_OVERDUE_DAYS
  ).length;

  const handleRowClick = (e, item) => {
    if (e.target.closest('button, a, input, select, textarea, label')) return;
    if (window.getSelection()?.toString()) return;
    onView({ id: item.projectId });
  };

  return (
    <section className={`panel${dense ? ' is-dense' : ''}`} ref={panelRef}>
      <div className="panel-head">
        <div>
          <h2>回款进度</h2>
          <p className="panel-desc">
            项目签约后自动进入回款待办；一次性订阅多年且逐年付款的按签约周年日逐年提醒，其他分批付款按项目详情里的批次拆开
          </p>
        </div>
        <ListTools
          dense={dense}
          onDenseChange={setDense}
          perPage={perPage}
          onPerPageChange={setPerPage}
          autoRows={autoRows}
        />
      </div>
      <div className="stat-pills">
        <span className="pill pill-info">待回款 {sorted.length} 笔</span>
        <span className="pill pill-warn">待回款总额 {formatMoney(totalAmount)} 元</span>
        <span className="pill pill-info">未开票 {uninvoiced} 笔</span>
        <span className={`pill ${overdue > 0 ? 'pill-danger' : 'pill-info'}`}>
          超 {INVOICE_OVERDUE_DAYS} 天未开票 {overdue} 笔
        </span>
      </div>
      <div
        className="table-wrap fit-scroll"
        ref={scrollRef}
        style={maxHeight > 0 ? { '--fit-max': `${maxHeight}px` } : undefined}
      >
        <table className="table">
          <thead>
            <tr>
              <th>项目 / 最终客户</th>
              <th>类型</th>
              <th>期次</th>
              <th>应开票日</th>
              <th className="num">待回款金额</th>
              <th>是否开票</th>
              <th>距开票时长</th>
              <th className="ops">操作</th>
            </tr>
          </thead>
          <tbody>
            {paged.map((item) => (
              <tr key={item.id} className="row-clickable" onClick={(e) => handleRowClick(e, item)}>
                <td>
                  <button
                    type="button"
                    className="link-name"
                    onClick={() => onView({ id: item.projectId })}
                    title={`${item.projectName} · 查看项目详情`}
                  >
                    {item.projectName}
                  </button>
                  <div className="cell-sub">
                    <button
                      type="button"
                      className="link-btn"
                      onClick={() => onCustomer({ customerId: item.customerId })}
                    >
                      {item.customerName}
                    </button>
                  </div>
                </td>
                <td>{item.category === 'renew' ? '续约' : item.category === 'new' ? '新签' : '历史'}</td>
                <td>{item.batchLabel || '一次性付款'}</td>
                <td>{formatDate(item.dueDate)}</td>
                <td className="num strong">{formatMoney(item.amount)}</td>
                <td>
                  <select
                    className={`invoice-select${item.invoiced ? ' is-invoiced' : ''}`}
                    value={item.invoiced ? 'invoiced' : 'uninvoiced'}
                    onChange={(e) => onInvoiceChange(item, e.target.value === 'invoiced')}
                    aria-label={`${item.projectName} 是否开票`}
                  >
                    <option value="uninvoiced">未开票</option>
                    <option value="invoiced">已开票</option>
                  </select>
                </td>
                <td>
                  <InvoicedCell item={item} today={today} />
                </td>
                <td className="ops">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => onMarkPaid(item)}
                    title="点击表示这笔已回款，不再出现在回款进度里"
                  >
                    <Icon name="check" size={14} />
                    已回款
                  </button>
                  <span className="row-chevron">
                    <Icon name="chevronRight" />
                  </span>
                </td>
              </tr>
            ))}
            {paged.length === 0 && (
              <tr>
                <td colSpan={8} className="empty">
                  <div className="empty-state">
                    <p>暂无待回款项目，项目签约后会自动同步到这里</p>
                  </div>
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <Pagination page={page} total={sorted.length} perPage={pageSize} onChange={setPage} />
    </section>
  );
}
