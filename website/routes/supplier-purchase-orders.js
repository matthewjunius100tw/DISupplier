'use strict';
const express = require('express');
const security = require('../utils/account-security');
const { SUPPLIER } = require('../utils/permissions');
const declineOrder = require('../services/po-decline');
const router = express.Router();
const BASE = '/supplier/purchase-orders';
const statuses = ['Issued','Confirmed','Completed','Cancelled','Declined'];
const badges = {Issued:'bg-primary',Confirmed:'bg-info text-dark',Completed:'bg-success',Cancelled:'bg-secondary',Declined:'bg-danger'};
// Same visibility rule as the supplier dashboard. Never reveal cancelled drafts.
const visible = `(st.status_name IN ('Issued','Confirmed','Completed') OR
    (st.status_name IN ('Cancelled','Declined') AND EXISTS (
        SELECT 1 FROM purchase_order_status_history h
        JOIN statuses hs ON hs.status_id=h.status_id AND hs.status_type='Purchase Order'
        WHERE h.purchase_order_id=po.purchase_order_id AND hs.status_name IN ('Issued','Confirmed','Completed','Declined')
    )))`;
const from = ` FROM purchase_orders po JOIN statuses st ON st.status_id=po.status_id AND st.status_type='Purchase Order'
    JOIN projects p ON p.project_id=po.project_id JOIN companies c ON c.company_id=p.company_id `;
const scope = ` po.supplier_id=? AND ${visible} `;
const isSupplier = u => !!u && u.role_name===SUPPLIER && u.company_id===null && !!u.supplier_id;
const text = v => typeof v==='string'?v.trim():'';
const validId = v => typeof v==='string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const quantity = v => v==null?'—':String(v).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/,'');
// Preserve DECIMAL values without conversion through binary floating point.
function money(v){if(v==null)return '—';const [a,b='']=String(v).split('.');return a.replace(/\B(?=(\d{3})+(?!\d))/g,',')+'.'+b.padEnd(2,'0').slice(0,2);}
function url(state={}){const p=new URLSearchParams();for(const [k,v] of Object.entries(state))if(v!==''&&v!=null)p.set(k,String(v));return BASE+(p.size?'?'+p:'');}
function filters(q){const size=Number(q.pageSize),page=Number(q.page);return {search:text(q.search).slice(0,150),status:statuses.includes(q.status)?q.status:'',pageSize:[25,50,100].includes(size)?size:25,page:Number.isSafeInteger(page)&&page>0?page:1};}
function pagination(total,f){const last=Math.max(1,Math.ceil(total/f.pageSize)),page=Math.min(last,f.page),start=Math.max(1,Math.min(page-2,last-4));const href=n=>url({...f,page:n});return {page,total,offset:(page-1)*f.pageSize,startRecord:total?(page-1)*f.pageSize+1:0,endRecord:Math.min(total,page*f.pageSize),hasPrevious:page>1,hasNext:page<last,firstUrl:href(1),previousUrl:href(Math.max(1,page-1)),nextUrl:href(Math.min(last,page+1)),lastUrl:href(last),pages:Array.from({length:Math.min(5,last-start+1)},(_,i)=>({number:start+i,active:start+i===page,url:href(start+i)}))};}
const notices={declined:'Purchase order declined. Reserved stock restored.',reason:'Please enter a decline reason (1–1000 characters).',reservation:'This order has an unsupported reservation history or delivery record. Contact Platform Admin; no stock was changed.',confirmed:'Purchase order confirmed successfully.',closed:'This order is not available or is no longer awaiting confirmation.',invalid:'This order has incomplete commercial information. Please contact the buyer.',busy:'The order is being processed. Please refresh and try again.'};
router.use((req,res,next)=>{if(!isSupplier(req.user))return res.status(403).send('Access denied.');res.set('Cache-Control','private, no-store');return ['GET','HEAD'].includes(req.method)?next():security.requireSameOrigin(req,res,next);});
router.get('/',async(req,res)=>{
    const f=filters(req.query),id=req.user.supplier_id;
    const notice=Object.hasOwn(notices,text(req.query.notice))?text(req.query.notice):'';
    if(!req.get('HX-Request'))return res.render('index',{title:'DISupplier - Supplier Purchase Orders',where:url({...f,notice})});
    try{
        const db=security.db();const run=async(sql,params)=>(await db.execute(sql,params))[0];
        const parts=[scope],params=[id];
        if(f.status){parts.push('st.status_name=?');params.push(f.status);}
        if(f.search){parts.push('(po.po_number LIKE ? OR c.company_name LIKE ? OR p.project_name LIKE ?)');params.push(...Array(3).fill('%'+f.search+'%'));}
        const where=' WHERE '+parts.join(' AND ');
        const counts=await run('SELECT st.status_name,COUNT(*) AS total'+from+' WHERE '+scope+' GROUP BY st.status_name',[id]);
        const n=Object.fromEntries(counts.map(r=>[r.status_name,Number(r.total)]));
        const [count]=await run('SELECT COUNT(*) AS total'+from+where,params);
        const pg=pagination(Number(count.total),f);
        const orders=await run(`SELECT po.purchase_order_id,po.po_number,c.company_name,p.project_name,p.location,st.status_name,
            (SELECT d.reason FROM purchase_order_declines d WHERE d.purchase_order_id=po.purchase_order_id) AS decline_reason,
            DATE_FORMAT(po.order_date,'%d/%m/%Y') AS order_date,DATE_FORMAT(po.expected_delivery_date,'%d/%m/%Y') AS expected_date,
            (SELECT CASE WHEN COUNT(*)=0 OR COUNT(i.agreed_unit_price)<>COUNT(*) THEN NULL ELSE ROUND(SUM(i.ordered_quantity*i.agreed_unit_price),2) END FROM purchase_order_items i WHERE i.purchase_order_id=po.purchase_order_id) AS total_value
            ${from}${where} ORDER BY CASE WHEN st.status_name='Issued' THEN 0 ELSE 1 END,po.order_date DESC,po.po_number DESC,po.purchase_order_id DESC LIMIT ? OFFSET ?`,[...params,f.pageSize,pg.offset]);
        const items=new Map(),history=new Map();
        if(orders.length){
            const ids=orders.map(r=>r.purchase_order_id),marks=ids.map(()=>'?').join(',');
            const rows=await run(`SELECT i.purchase_order_id,i.po_item_id,m.material_id,m.material_name,m.unit,i.ordered_quantity,i.agreed_unit_price,ROUND(i.ordered_quantity*i.agreed_unit_price,2) AS line_value
                FROM purchase_order_items i JOIN purchase_orders po ON po.purchase_order_id=i.purchase_order_id JOIN statuses st ON st.status_id=po.status_id AND st.status_type='Purchase Order'
                LEFT JOIN supplier_materials sm ON sm.supplier_material_id=i.supplier_material_id AND sm.supplier_id=po.supplier_id
                LEFT JOIN project_materials_requirements r ON r.requirement_id=i.requirement_id
                LEFT JOIN project_activities pa ON pa.activity_id=r.activity_id AND pa.project_id=po.project_id
                LEFT JOIN materials m ON m.material_id=COALESCE(sm.material_id,CASE WHEN pa.activity_id IS NOT NULL THEN r.material_id END)
                WHERE ${scope} AND po.purchase_order_id IN (${marks}) ORDER BY m.material_name,i.po_item_id`,[id,...ids]);
            for(const r of rows){if(!items.has(r.purchase_order_id))items.set(r.purchase_order_id,[]);items.get(r.purchase_order_id).push({...r,ordered:quantity(r.ordered_quantity),price:money(r.agreed_unit_price),amount:money(r.line_value)});}
            const events=await run(`SELECT h.purchase_order_id,hs.status_name,DATE_FORMAT(h.changed_at,'%Y-%m-%dT%H:%i:%sZ') AS changed_iso
                FROM purchase_order_status_history h JOIN purchase_orders po ON po.purchase_order_id=h.purchase_order_id JOIN statuses st ON st.status_id=po.status_id AND st.status_type='Purchase Order' JOIN statuses hs ON hs.status_id=h.status_id AND hs.status_type='Purchase Order'
                WHERE ${scope} AND po.purchase_order_id IN (${marks}) AND hs.status_name<>'Draft' ORDER BY h.changed_at,h.history_id`,[id,...ids]);
            for(const r of events){if(!history.has(r.purchase_order_id))history.set(r.purchase_order_id,[]);history.get(r.purchase_order_id).push(r);}
        }
        return res.render('supplier-purchase-orders/index',{supplier:req.user.supplier_name,search:f.search,statusOptions:[{value:'',label:'All statuses'},...statuses.map(v=>({value:v,label:v}))].map(v=>({...v,selected:v.value===f.status})),pageSizes:[25,50,100].map(v=>({value:v,selected:v===f.pageSize})),pagination:pg,notice:notices[notice],success:['confirmed','declined'].includes(notice),summary:[{label:'Awaiting Confirmation',count:n.Issued||0,url:url({status:'Issued'})},{label:'Confirmed',count:n.Confirmed||0,url:url({status:'Confirmed'})},{label:'Completed',count:n.Completed||0,url:url({status:'Completed'})},{label:'Declined / Cancelled',count:(n.Declined||0)+(n.Cancelled||0)}],state:{...f,page:pg.page},orders:orders.map(r=>({...r,amount:money(r.total_value),badge:badges[r.status_name],issued:r.status_name==='Issued',items:items.get(r.purchase_order_id)||[],history:history.get(r.purchase_order_id)||[]}))});
    }catch(e){console.error('Supplier purchase orders:',e.code||e.name);return res.status(500).send('<div class="alert alert-danger mt-4">Unable to load purchase orders.</div>');}
});
// Shared with tests. The supplier account and session are locked and checked again inside the transaction.
async function confirmOrder(c,actor,poId){
    if(!isSupplier(actor)||Number(actor.must_change_password)===1)throw security.businessError(403,'Access denied.');
    const [orders]=await c.execute(`SELECT po.purchase_order_id,po.status_id,st.status_name FROM purchase_orders po JOIN statuses st ON st.status_id=po.status_id AND st.status_type='Purchase Order' WHERE po.purchase_order_id=? AND po.supplier_id=? FOR UPDATE`,[poId,actor.supplier_id]);
    if(orders.length!==1||orders[0].status_name!=='Issued')return 'closed';
    // Verify issued commercial terms and ownership, not today's listing price or free stock.
    const [items]=await c.execute(`SELECT i.po_item_id,(i.ordered_quantity>0 AND i.agreed_unit_price IS NOT NULL AND i.agreed_unit_price>=0 AND sm.supplier_id=? AND sm.material_id=r.material_id AND pa.project_id=po.project_id) AS valid FROM purchase_order_items i JOIN purchase_orders po ON po.purchase_order_id=i.purchase_order_id LEFT JOIN supplier_materials sm ON sm.supplier_material_id=i.supplier_material_id LEFT JOIN project_materials_requirements r ON r.requirement_id=i.requirement_id LEFT JOIN project_activities pa ON pa.activity_id=r.activity_id WHERE i.purchase_order_id=? FOR UPDATE`,[actor.supplier_id,poId]);
    if(!items.length||items.some(i=>Number(i.valid)!==1))return 'invalid';
    const [target]=await c.execute("SELECT status_id FROM statuses WHERE status_type='Purchase Order' AND status_name='Confirmed'");
    if(target.length!==1)throw new Error('Confirmed status missing or duplicated.');
    const [result]=await c.execute('UPDATE purchase_orders SET status_id=? WHERE purchase_order_id=? AND supplier_id=? AND status_id=?',[target[0].status_id,poId,actor.supplier_id,orders[0].status_id]);
    if(result.affectedRows!==1)throw new Error('Concurrent purchase order status update.');
    // Existing history trigger records the change. Stock was reserved at issuance; no inventory write.
    await require('../services/notifications').purchaseOrder(c, 'po_confirmed', poId);
    return 'confirmed';
}
router.post('/confirm',async(req,res)=>{
    const b=req.body||{},f=filters(b),poId=text(b.purchase_order_id);
    if(!validId(poId))return res.redirect(303,url({...f,notice:'closed'}));
    try{
        const notice=await security.withTransaction(async c=>{const actor=await security.lockAuthenticatedUser(c,req);if(!isSupplier(actor)||actor.supplier_id!==req.user.supplier_id)throw security.businessError(403,'Access denied.');return confirmOrder(c,actor,poId);});
        return res.redirect(303,url({...f,notice}));
    }catch(e){if(e.httpStatus)return res.status(e.httpStatus).send('Your session is no longer authorized. Please sign in again.');if(['ER_LOCK_DEADLOCK','ER_LOCK_WAIT_TIMEOUT'].includes(e.code))return res.redirect(303,url({...f,notice:'busy'}));console.error('Supplier confirmation:',e.code||e.name);return res.status(500).send('Unable to confirm the order. Return to Purchase Orders and try again.');}
});
router.post('/decline',async(req,res)=>{
    const b=req.body||{},f=filters(b),poId=text(b.purchase_order_id),reason=text(b.reason);
    if(!validId(poId))return res.redirect(303,url({...f,notice:'closed'}));
    if(!reason||reason.length>1000)return res.redirect(303,url({...f,notice:'reason'}));
    try{
        const notice=await security.withTransaction(async c=>{
            const actor=await security.lockAuthenticatedUser(c,req);
            if(!isSupplier(actor)||actor.supplier_id!==req.user.supplier_id)throw security.businessError(403,'Access denied.');
            return declineOrder(c,actor,poId,reason);
        });
        return res.redirect(303,url({...f,notice,status:notice==='declined'?'Declined':f.status,page:notice==='declined'?1:f.page}));
    }catch(e){
        if(e.httpStatus)return res.status(e.httpStatus).send('Your session is no longer authorized. Please sign in again.');
        if(['ER_LOCK_DEADLOCK','ER_LOCK_WAIT_TIMEOUT'].includes(e.code))return res.redirect(303,url({...f,notice:'busy'}));
        console.error('Supplier decline:',e.code||e.name);
        return res.status(500).send('Unable to decline the order. The transaction was rolled back. Return to Purchase Orders.');
    }
});
module.exports=router;
module.exports.confirmOrder=confirmOrder;
module.exports.filters=filters;
module.exports.pagination=pagination;
