'use strict';

// Notifications are written on the same transaction as the originating action.
// No existing business table is modified by this service.
const COMPANY_ROLES = ['Company Admin', 'Project Manager', 'Procurement Officer', 'Site Engineer'];
const rules = Object.freeze({
    po_issued: ['Purchase order issued', 'supplier', '/supplier/purchase-orders'],
    po_confirmed: ['Purchase order confirmed', 'procurement', '/procurement'],
    po_declined: ['Purchase order declined', 'procurement', '/procurement'],
    delivery_scheduled: ['Delivery scheduled', 'site', '/deliveries'],
    delivery_dispatched: ['Delivery dispatched', 'site', '/receiving'],
    delivery_received: ['Goods receipt recorded', 'supplier', '/supplier/deliveries'],
    po_completed_supplier: ['Purchase order completed', 'supplier', '/supplier/purchase-orders'],
    po_completed_company: ['Purchase order completed', 'management', '/procurement'],
    evaluation_created: ['New supplier evaluation', 'supplier', '/supplier/performance'],
    requirement_created: ['New material requirement', 'procurement', '/procurement'],
    material_request_submitted: ['New material request', 'platform', '/material-requests'],
    material_request_approved: ['Material request approved', 'supplier', '/supplier/material-requests'],
    material_request_rejected: ['Material request rejected', 'supplier', '/supplier/material-requests']
});

const companyRoles = {
    procurement: ['Procurement Officer'],
    site: ['Site Engineer'],
    management: ['Procurement Officer', 'Project Manager', 'Company Admin']
};

async function emit(c, event, context) {
    const rule = rules[event];
    if (!rule) throw new Error('Unknown notification event');
    const [title, audience, link] = rule;
    let where, params;
    if (audience === 'supplier') {
        if (!context.supplier_id) throw new Error('Missing notification supplier');
        where = "r.role_name='Supplier' AND u.company_id IS NULL AND u.supplier_id=? AND EXISTS (SELECT 1 FROM suppliers s WHERE s.supplier_id=u.supplier_id AND s.is_active=1)";
        params = [context.supplier_id];
    } else if (audience === 'platform') {
        where = "r.role_name='Platform Admin' AND u.company_id IS NULL AND u.supplier_id IS NULL";
        params = [];
    } else {
        if (!context.company_id) throw new Error('Missing notification company');
        const roles = companyRoles[audience];
        where = `u.company_id=? AND u.supplier_id IS NULL AND r.role_name IN (${roles.map(()=>'?').join(',')}) AND EXISTS (SELECT 1 FROM companies co WHERE co.company_id=u.company_id AND co.is_active=1)`;
        params = [context.company_id, ...roles];
    }
    const message = String(context.message).slice(0, 500);
    await c.execute(`INSERT INTO notifications
        (notification_id,recipient_user_id,recipient_role,recipient_company_id,recipient_supplier_id,project_id,po_id,request_id,event_type,title,message,link_path,created_at)
        SELECT UUID(),u.user_id,r.role_name,u.company_id,u.supplier_id,?,?,?,?,?,?,?,UTC_TIMESTAMP(6)
        FROM users u JOIN roles r ON r.role_id=u.role_id
        WHERE u.is_active=1 AND (${where})`, [context.project_id||null,context.po_id||null,context.request_id||null,event,title,message,link,...params]);
}

async function purchaseOrder(c, event, poId, extra='') {
    const [rows] = await c.execute(`SELECT po.purchase_order_id AS po_id,po.po_number,po.supplier_id,p.project_id,p.company_id
        FROM purchase_orders po JOIN projects p ON p.project_id=po.project_id WHERE po.purchase_order_id=?`,[poId]);
    if (rows.length!==1) throw new Error('Notification order missing');
    const r=rows[0];
    await emit(c,event,{...r,message:`${r.po_number}${extra ? ' — '+extra : ''}.`});
}
async function requirement(c, requirementId) {
    const [rows]=await c.execute(`SELECT p.project_id,p.company_id,p.project_name,m.material_name
        FROM project_materials_requirements r JOIN project_activities a ON a.activity_id=r.activity_id
        JOIN projects p ON p.project_id=a.project_id JOIN materials m ON m.material_id=r.material_id WHERE r.requirement_id=?`,[requirementId]);
    if(rows.length!==1)throw new Error('Notification requirement missing');
    const r=rows[0]; await emit(c,'requirement_created',{...r,message:`${r.project_name} — ${r.material_name}.`});
}
async function materialRequest(c,event,requestId) {
    const [rows]=await c.execute(`SELECT request_id,supplier_id,material_name FROM material_requests WHERE request_id=?`,[requestId]);
    if(rows.length!==1)throw new Error('Notification material request missing');
    const r=rows[0]; await emit(c,event,{...r,message:`${r.material_name}.`});
}

// Scope is checked on EVERY read and mutation; role/tenant changes hide old notices.
// A supplier must still own the referenced PO or material request.
function scope(user) {
    if (!user || !user.user_id || Number(user.must_change_password)===1) return {sql:'1=0',params:[]};
    const base='n.recipient_user_id=? AND n.recipient_role=?';
    const params=[user.user_id,user.role_name];
    if(user.role_name==='Platform Admin' && user.is_platform_admin===true && user.company_id===null && !user.supplier_id)
        return {sql:base+' AND n.recipient_company_id IS NULL AND n.recipient_supplier_id IS NULL',params};
    if(user.role_name==='Supplier' && user.is_supplier===true && user.company_id===null && user.supplier_id)
        return {sql:base+` AND n.recipient_company_id IS NULL AND n.recipient_supplier_id=?
            AND (n.po_id IS NULL OR EXISTS (SELECT 1 FROM purchase_orders po WHERE po.purchase_order_id=n.po_id AND po.supplier_id=n.recipient_supplier_id))
            AND (n.request_id IS NULL OR EXISTS (SELECT 1 FROM material_requests mr WHERE mr.request_id=n.request_id AND mr.supplier_id=n.recipient_supplier_id))`,params:[...params,user.supplier_id]};
    if(COMPANY_ROLES.includes(user.role_name)&&user.company_id&&!user.supplier_id)
        return {sql:base+` AND n.recipient_company_id=? AND n.recipient_supplier_id IS NULL
            AND (n.project_id IS NULL OR EXISTS (SELECT 1 FROM projects p WHERE p.project_id=n.project_id AND p.company_id=n.recipient_company_id))`,params:[...params,user.company_id]};
    return {sql:'1=0',params:[]};
}
const links = new Set(Object.values(rules).map(r=>r[2]));
function safeLink(path){return links.has(path)?path:'/dashboard';}
// Resolve these destinations from scoped notification metadata, including existing notices.
function destination(r) {
    if (r.event_type === 'requirement_created' && r.link_path === '/procurement') {
        if (typeof r.project_id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(r.project_id)) {
            return '/projects/' + encodeURIComponent(r.project_id) + '/details?tab=materials';
        }
        return '/procurement?tab=materials';
    }
    if ((r.event_type === 'po_confirmed' || r.event_type === 'po_completed_company') && r.link_path === '/procurement') {
        return '/procurement?tab=orders';
    }
    return safeLink(r.link_path);
}
function toView(r){const {event_type,project_id,...view}=r;return {...view,link_path:destination(r),unread:r.read_at==null};}
async function list(db,user,{limit=10,offset=0,unreadOnly=false}={}){
    const s=scope(user),condition=s.sql+(unreadOnly?' AND n.read_at IS NULL':'');
    const [[count]]=await db.execute(`SELECT COUNT(*) AS total FROM notifications n WHERE ${condition}`,s.params);
    const [[unread]]=await db.execute(`SELECT COUNT(*) AS total FROM notifications n WHERE ${s.sql} AND n.read_at IS NULL`,s.params);
    const total=Number(count.total),last=Math.max(1,Math.ceil(total/limit));
    offset=Math.min(offset,(last-1)*limit);
    const [rows]=await db.execute(`SELECT n.notification_id,n.title,n.message,n.link_path,n.event_type,n.project_id,n.read_at,DATE_FORMAT(n.created_at,'%Y-%m-%dT%H:%i:%sZ') AS created_iso
        FROM notifications n WHERE ${condition} ORDER BY n.created_at DESC,n.notification_id DESC LIMIT ? OFFSET ?`,[...s.params,limit,offset]);
    return {rows:rows.map(toView),total,unread:Number(unread.total),page:Math.floor(offset/limit)+1,last};
}
async function mark(db,user,id){
    const s=scope(user);
    const [result]=await db.execute(`UPDATE notifications n SET read_at=COALESCE(n.read_at,UTC_TIMESTAMP(6)) WHERE ${s.sql}`+(id?' AND n.notification_id=?':' AND n.read_at IS NULL'),[...s.params,...(id?[id]:[])]);
    return result.affectedRows;
}
async function find(db,user,id){const s=scope(user);const [rows]=await db.execute(`SELECT n.link_path,n.event_type,n.project_id FROM notifications n WHERE ${s.sql} AND n.notification_id=?`,[...s.params,id]);return rows.length?destination(rows[0]):null;}
module.exports={purchaseOrder,requirement,materialRequest,scope,list,mark,find,safeLink};
