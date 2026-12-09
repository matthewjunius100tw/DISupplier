'use strict';
const {randomUUID}=require('node:crypto');
const security=require('../utils/account-security');
const {SUPPLIER}=require('../utils/permissions');
const error=(message)=>{throw security.businessError(409,message);};
const isSupplier=u=>!!u&&u.role_name===SUPPLIER&&u.company_id===null&&!!u.supplier_id&&Number(u.must_change_password)!==1;
const id=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
// DECIMAL(15,3), compare in integer thousandths (safe within JS integer range).
function milli(v){const s=String(v??'');if(!/^\d{1,12}(\.\d{1,3})?$/.test(s))return null;const [a,b='']=s.split('.');return BigInt(a)*1000n+BigInt(b.padEnd(3,'0'));}
function validDate(s){if(typeof s!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(s))return false;const d=new Date(s+'T00:00:00Z');return !Number.isNaN(+d)&&d.toISOString().slice(0,10)===s;}
const openSql="ds.status_type='Delivery' AND ds.status_name IN ('Scheduled','In Transit')";
async function openShipments(c,poId){const [r]=await c.execute(`SELECT d.delivery_id,d.delivery_number,DATE_FORMAT(d.scheduled_date,'%Y-%m-%d') AS scheduled_date,ds.status_name,sp.po_item_id,sp.planned_quantity,sp.dispatched_at,DATE_FORMAT(sp.dispatched_on,'%Y-%m-%d') AS dispatch_date FROM deliveries d JOIN statuses ds ON ds.status_id=d.status_id LEFT JOIN supplier_delivery_plans sp ON sp.delivery_id=d.delivery_id WHERE d.purchase_order_id=? AND ${openSql} FOR UPDATE`,[poId]);return r;}
async function statusId(c,name){const [r]=await c.execute("SELECT status_id FROM statuses WHERE status_type='Delivery' AND status_name=?",[name]);if(r.length!==1)error('Delivery status configuration is invalid.');return r[0].status_id;}
async function change(c,actor,action,b){
    if(!isSupplier(actor))throw security.businessError(403,'Access denied.');
    const poId=b.purchase_order_id,deliveryId=b.delivery_id;
    if(!id(poId)||(!['schedule','edit','dispatch','cancel'].includes(action))||(action!=='schedule'&&!id(deliveryId)))error('Invalid shipment request.');
    const [orders]=await c.execute(`SELECT po.po_number,DATE_FORMAT(po.order_date,'%Y-%m-%d') AS order_date,DATE_FORMAT(CURDATE(),'%Y-%m-%d') AS today,ps.status_name FROM purchase_orders po JOIN statuses ps ON ps.status_id=po.status_id AND ps.status_type='Purchase Order' WHERE po.purchase_order_id=? AND po.supplier_id=? FOR UPDATE`,[poId,actor.supplier_id]);
    if(orders.length!==1||orders[0].status_name!=='Confirmed')error('Only your own confirmed orders can be scheduled or dispatched.');
    const order=orders[0];
    const active=await openShipments(c,poId);
    if(action==='schedule'&&active.length)error('Receive or cancel the existing open shipment before scheduling another.');
    if(action!=='schedule'&&(active.length!==1||active[0].delivery_id!==deliveryId||active[0].status_name!=='Scheduled'||!active[0].po_item_id))error('The shipment is no longer editable. Refresh Deliveries.');
    if(action==='cancel'){
        const target=await statusId(c,'Cancelled');
        await c.execute('UPDATE deliveries SET status_id=? WHERE delivery_id=?',[target,deliveryId]);
        await c.execute('UPDATE supplier_delivery_plans SET cancelled_at=UTC_TIMESTAMP() WHERE delivery_id=?',[deliveryId]);
        return 'cancelled';
    }
    const [items]=await c.execute(`SELECT i.po_item_id,i.ordered_quantity,COALESCE((SELECT SUM(di.accepted_quantity) FROM delivery_items di JOIN deliveries dd ON dd.delivery_id=di.delivery_id AND dd.purchase_order_id=i.purchase_order_id WHERE di.po_item_id=i.po_item_id),0) AS accepted_quantity FROM purchase_order_items i JOIN purchase_orders po ON po.purchase_order_id=i.purchase_order_id JOIN project_materials_requirements r ON r.requirement_id=i.requirement_id JOIN project_activities pa ON pa.activity_id=r.activity_id AND pa.project_id=po.project_id WHERE i.purchase_order_id=? FOR UPDATE`,[poId]);
    const [[itemCount]]=await c.execute('SELECT COUNT(*) AS n FROM purchase_order_items WHERE purchase_order_id=?',[poId]);
    if(items.length!==1||Number(itemCount.n)!==1)error('Shipment planning currently supports consistent single-material purchase orders only.');
    const item=items[0],ordered=milli(item.ordered_quantity),accepted=milli(item.accepted_quantity);
    if(ordered===null||accepted===null||ordered<=accepted)error('No outstanding quantity remains.');
    const remaining=ordered-accepted;
    if(action==='dispatch'){
        const plan=active[0],q=milli(plan.planned_quantity);
        if(plan.po_item_id!==item.po_item_id||q===null||q<=0n||q>remaining)error('Planned quantity exceeds the remaining order quantity. Edit the shipment first.');
        const target=await statusId(c,'In Transit');
        await c.execute('UPDATE deliveries SET status_id=? WHERE delivery_id=?',[target,deliveryId]);
        await c.execute('UPDATE supplier_delivery_plans SET dispatched_at=UTC_TIMESTAMP(), dispatched_on=CURDATE() WHERE delivery_id=?',[deliveryId]);
        await require('./notifications').purchaseOrder(c, 'delivery_dispatched', poId, plan.delivery_number);
        return 'dispatched';
    }
    const q=milli(b.planned_quantity),date=b.scheduled_date,note=typeof b.supplier_note==='string'?b.supplier_note.trim():'';
    if(q===null||q<=0n||q>remaining)error('Planned quantity must be positive and cannot exceed outstanding accepted quantity.');
    if(!validDate(date)||date<order.today||date<order.order_date)error('Scheduled delivery date must be today or later and not before the order date.');
    if(note.length>1000)error('Shipment notes can contain up to 1000 characters.');
    if(action==='edit'){
        if(active[0].po_item_id!==item.po_item_id)error('Shipment item mismatch.');
        await c.execute('UPDATE deliveries SET scheduled_date=? WHERE delivery_id=?',[date,deliveryId]);
        await c.execute('UPDATE supplier_delivery_plans SET planned_quantity=?,supplier_note=? WHERE delivery_id=?',[b.planned_quantity,note||null,deliveryId]);
        return 'updated';
    }
    const base='DL-'+order.po_number.replace(/^PO-/,'');
    const [numbers]=await c.execute('SELECT delivery_number FROM deliveries WHERE purchase_order_id=? OR delivery_number LIKE ?',[poId,base+'%']);
    const used=new Set(numbers.map(r=>r.delivery_number));let number=base,n=1;while(used.has(number))number=base+'-'+String(++n).padStart(2,'0');
    const d=randomUUID(),target=await statusId(c,'Scheduled');
    await c.execute(`INSERT INTO deliveries (delivery_id,purchase_order_id,status_id,received_by,delivery_number,scheduled_date,actual_arrival_at,received_at,notes) VALUES (?,?,?,NULL,?,?,NULL,NULL,NULL)`,[d,poId,target,number,date]);
    await c.execute(`INSERT INTO supplier_delivery_plans (delivery_id,po_item_id,planned_quantity,supplier_note,created_by) VALUES (?,?,?,?,?)`,[d,item.po_item_id,b.planned_quantity,note||null,actor.user_id]);
    await require('./notifications').purchaseOrder(c, 'delivery_scheduled', poId, number+' scheduled for '+date);
    return 'scheduled';
}
module.exports={change,openShipments,statusId,milli,validDate,isSupplier};
