'use strict';
const express = require('express');
const security = require('../utils/account-security');
const { SUPPLIER } = require('../utils/permissions');
const { attachOrderItems } = require('../utils/evaluation-order-items');
const router = express.Router();
const BASE = '/supplier/performance';
const bands = ['Excellent', 'Good', 'Fair', 'Poor'];
const validScores = 'e.quality_score BETWEEN 0 AND 100 AND e.delivery_score BETWEEN 0 AND 100 AND e.service_score BETWEEN 0 AND 100';
const overall = '(e.quality_score + e.delivery_score + e.service_score) / 3';
const bandSQL = `CASE WHEN ${overall} >= 85 THEN 'Excellent' WHEN ${overall} >= 70 THEN 'Good' WHEN ${overall} >= 50 THEN 'Fair' ELSE 'Poor' END`;
const from = ` FROM purchase_orders po
 JOIN statuses ps ON ps.status_id=po.status_id AND ps.status_type='Purchase Order' AND ps.status_name='Completed'
 JOIN projects p ON p.project_id=po.project_id JOIN companies c ON c.company_id=p.company_id
 JOIN supplier_evaluations e ON e.purchase_order_id=po.purchase_order_id `;
const scope = `po.supplier_id=? AND ${validScores}`;
const num = v => Number(v) || 0;
const fmt = v => num(v).toLocaleString('en-US');
const score = v => v == null ? '—' : Number(v).toFixed(1);
const percent = (n, d) => num(d) > 0 ? (num(n) * 100 / num(d)).toFixed(1) + '%' : '—';
function rating(v) { return v == null ? { label: 'Not evaluated', badge: 'bg-secondary' } : Number(v) >= 85 ? { label: 'Excellent', badge: 'bg-success' } : Number(v) >= 70 ? { label: 'Good', badge: 'bg-primary' } : Number(v) >= 50 ? { label: 'Fair', badge: 'bg-warning text-dark' } : { label: 'Poor', badge: 'bg-danger' }; }
function isSupplier(u) { return !!u && u.is_supplier === true && u.role_name === SUPPLIER && u.company_id === null && !!u.supplier_id && Number(u.must_change_password) !== 1; }
function filters(q = {}) { const n = Number(q.page); return { search: typeof q.search === 'string' ? q.search.trim().slice(0, 150) : '', rating: bands.includes(q.rating) ? q.rating : '', pageSize: [25, 50, 100].includes(Number(q.pageSize)) ? Number(q.pageSize) : 25, page: Number.isSafeInteger(n) && n > 0 ? n : 1 }; }
function url(f = {}) { const p = new URLSearchParams(); for (const [k, v] of Object.entries(f)) if (v !== '' && v != null) p.set(k, String(v)); return BASE + (p.size ? '?' + p : ''); }
async function loadPerformance(db, supplierId, f) {
    const run = async (s, p) => (await db.execute(s, p))[0];
    const [summary] = await run(`SELECT COUNT(*) AS evaluations, COUNT(DISTINCT po.purchase_order_id) AS evaluated_orders,
 AVG(e.quality_score) AS quality,AVG(e.delivery_score) AS delivery,AVG(e.service_score) AS service,AVG(${overall}) AS overall,
 SUM(CASE WHEN ${overall}>=85 THEN 1 ELSE 0 END) AS excellent,
 SUM(CASE WHEN ${overall}>=70 AND ${overall}<85 THEN 1 ELSE 0 END) AS good,
 SUM(CASE WHEN ${overall}>=50 AND ${overall}<70 THEN 1 ELSE 0 END) AS fair,
 SUM(CASE WHEN ${overall}<50 THEN 1 ELSE 0 END) AS poor ${from} WHERE ${scope}`, [supplierId]);
    const [completed] = await run(`SELECT COUNT(*) AS total FROM purchase_orders po JOIN statuses ps ON ps.status_id=po.status_id AND ps.status_type='Purchase Order' AND ps.status_name='Completed' WHERE po.supplier_id=?`, [supplierId]);
    // Actual site receipts linked to dispatched supplier plans only. Never infer dates from historical rows.
    const [delivery] = await run(`SELECT COUNT(*) AS inspected,
 SUM(CASE WHEN di.rejected_quantity>0 THEN 1 ELSE 0 END) AS affected,
 SUM(CASE WHEN d.actual_arrival_at IS NOT NULL AND d.scheduled_date IS NOT NULL AND DATE(d.actual_arrival_at)>=sp.dispatched_on THEN 1 ELSE 0 END) AS timed,
 SUM(CASE WHEN d.actual_arrival_at IS NOT NULL AND d.scheduled_date IS NOT NULL AND DATE(d.actual_arrival_at)>=sp.dispatched_on AND DATE(d.actual_arrival_at)<=DATE(d.scheduled_date) THEN 1 ELSE 0 END) AS on_time
 FROM supplier_delivery_plans sp JOIN deliveries d ON d.delivery_id=sp.delivery_id
 JOIN purchase_orders po ON po.purchase_order_id=d.purchase_order_id
 JOIN statuses ps ON ps.status_id=po.status_id AND ps.status_type='Purchase Order' AND ps.status_name IN ('Confirmed','Completed')
 JOIN statuses ds ON ds.status_id=d.status_id AND ds.status_type='Delivery' AND ds.status_name IN ('Delivered','Partially Delivered')
 JOIN purchase_order_items i ON i.po_item_id=sp.po_item_id AND i.purchase_order_id=po.purchase_order_id
 JOIN delivery_items di ON di.delivery_id=d.delivery_id AND di.po_item_id=i.po_item_id
 WHERE po.supplier_id=? AND sp.dispatched_at IS NOT NULL AND sp.dispatched_on IS NOT NULL AND sp.cancelled_at IS NULL
 AND d.received_at IS NOT NULL AND d.received_by IS NOT NULL AND di.delivered_quantity>0`, [supplierId]);
    const parts = [scope], params = [supplierId];
    if (f.search) { parts.push('(po.po_number LIKE ? OR c.company_name LIKE ? OR p.project_name LIKE ?)'); params.push(...Array(3).fill('%' + f.search + '%')); }
    if (f.rating) { parts.push(`(${bandSQL})=?`); params.push(f.rating); }
    const where = ' WHERE ' + parts.join(' AND ');
    const [count] = await run('SELECT COUNT(*) AS total' + from + where, params);
    const total = num(count.total), last = Math.max(1, Math.ceil(total / f.pageSize)), page = Math.min(last, f.page), offset = (page - 1) * f.pageSize, start = Math.max(1, Math.min(page - 2, last - 4));
    const href = p => url({ ...f, page: p });
    const rows = await run(`SELECT e.evaluation_id,po.purchase_order_id,po.po_number,c.company_name,p.project_name,DATE_FORMAT(e.evaluated_at,'%d/%m/%Y') AS evaluated_date,e.quality_score,e.delivery_score,e.service_score,e.comments,${overall} AS overall ${from}${where} ORDER BY e.evaluated_at DESC,e.evaluation_id DESC LIMIT ? OFFSET ?`, [...params, f.pageSize, offset]);
    await attachOrderItems(db, rows, 'po.supplier_id = ?', [supplierId]);
    return { summary: { overall: score(summary.overall), rating: rating(summary.overall), evaluations: fmt(summary.evaluations), completed: fmt(completed.total), evaluated: fmt(summary.evaluated_orders), coverage: percent(summary.evaluated_orders, completed.total) }, scores: [['Material Quality', summary.quality], ['Delivery Performance', summary.delivery], ['Service Quality', summary.service]].map(([label, v]) => ({ label, value: score(v), width: Math.max(0, Math.min(100, num(v))) })), distribution: bands.map(label => ({ label, count: fmt(summary[label.toLowerCase()]), width: num(summary.evaluations) ? num(summary[label.toLowerCase()]) * 100 / num(summary.evaluations) : 0, badge: rating({ Excellent: 85, Good: 70, Fair: 50, Poor: 0 }[label]).badge })), delivery: { inspected: fmt(delivery.inspected), timed: fmt(delivery.timed), onTime: fmt(delivery.on_time), onTimeRate: percent(delivery.on_time, delivery.timed), affected: fmt(delivery.affected), rejectionRate: percent(delivery.affected, delivery.inspected) }, search: f.search, ratingOptions: [{ value: '', label: 'All ratings' }, ...bands.map(v => ({ value: v, label: v }))].map(v => ({ ...v, selected: v.value === f.rating })), pageSizes: [25, 50, 100].map(v => ({ value: v, selected: v === f.pageSize })), rows: rows.map(r => ({ ordered_items: r.ordered_items, ordered_total: r.ordered_total, evaluation_id: r.evaluation_id, po_number: r.po_number, company_name: r.company_name, project_name: r.project_name, evaluated_date: r.evaluated_date, quality: score(r.quality_score), delivery: score(r.delivery_score), service: score(r.service_score), overall: score(r.overall), rating: rating(r.overall), comments: r.comments })), pagination: { total, startRecord: total ? offset + 1 : 0, endRecord: Math.min(total, offset + f.pageSize), hasPrevious: page > 1, hasNext: page < last, firstUrl: href(1), previousUrl: href(Math.max(1, page - 1)), nextUrl: href(Math.min(last, page + 1)), lastUrl: href(last), pages: Array.from({ length: Math.min(5, last) }, (_, i) => ({ number: start + i, active: start + i === page, url: href(start + i) })), target: '#main', swap: 'innerHTML', pushUrl: 'true' } };
}
router.use((req, res, next) => { if (!isSupplier(req.user)) return res.status(403).send('Access denied.'); res.set('Cache-Control', 'private, no-store'); if (!['GET', 'HEAD'].includes(req.method)) return res.status(405).send('Read-only page.'); next(); });
router.get('/', async (req, res) => { const f = filters(req.query); if (!req.get('HX-Request')) return res.render('index', { title: 'DISupplier - Supplier Performance', where: url(f) }); try { const data = await loadPerformance(security.db(), req.user.supplier_id, f); return res.render('supplier-performance/index', { supplier: req.user.supplier_name, ...data }); } catch (e) { console.error('Supplier performance:', e.code || e.name); return res.status(500).send('<div class="alert alert-danger mt-4">Unable to load supplier performance. Please try again.</div>'); } });
module.exports = router;
module.exports.loadPerformance = loadPerformance;
module.exports.filters = filters;
module.exports.isSupplier = isSupplier;
