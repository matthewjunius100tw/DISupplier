'use strict';
const express = require('express');
const {randomUUID, randomInt} = require('node:crypto');
const security = require('../utils/account-security');
const {SUPPLIER} = require('../utils/permissions');
const supplierRouter = express.Router(), adminRouter = express.Router();
const SUP = '/supplier/material-requests', ADM = '/material-requests';
const STATUSES = ['Pending','Approved','Rejected','Withdrawn'];
const notices = {
    submitted: 'Material request submitted for Platform Admin approval.',
    withdrawn: 'Material request withdrawn.', approved: 'Material request approved and added to the global material catalog.',
    rejected: 'Material request rejected.', invalid: 'Please provide valid required information.',
    inactive: 'The selected category is inactive or no longer exists.',
    duplicate: 'An identical catalog material already exists. Use the existing material instead, or reject the request with an explanation.',
    pending: 'An identical pending request already exists in your account.',
    closed: 'This request is no longer pending or is not available to your account.',
    busy: 'The request is being processed. Please try again.'
};
const successCodes = ['submitted','withdrawn','approved','rejected'];
const text = v => typeof v === 'string' ? v.trim() : '';
const validId = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,36}$/.test(v);
const isSupplier = u => !!u && u.role_name === SUPPLIER && u.company_id === null && !!u.supplier_id;
function guard(admin) { return (req,res,next) => {
    if (!(admin ? security.isPlatformAdmin(req.user) : isSupplier(req.user))) return res.status(403).send('Access denied.');
    res.set('Cache-Control','no-store');
    return ['GET','HEAD'].includes(req.method) ? next() : security.requireSameOrigin(req,res,next);
}; }
supplierRouter.use(guard(false)); adminRouter.use(guard(true));
const run = async (sql,params=[]) => (await security.db().execute(sql,params))[0];
function pageUrl(base,params) { const q=new URLSearchParams(); for(const [k,v] of Object.entries(params)) if(v!=='' && v!=null) q.set(k,String(v)); return base+(q.size?'?'+q:''); }
function pagination(total,size,requested,base,state) {
    const last=Math.max(1,Math.ceil(total/size)), page=Math.min(last,Math.max(1,requested));
    const start=Math.max(1,Math.min(page-2,last-4)); const href=n=>pageUrl(base,{...state,page:n});
    return {page,size,offset:(page-1)*size,total,startRecord:total?(page-1)*size+1:0,endRecord:Math.min(total,page*size),hasPrevious:page>1,hasNext:page<last,firstUrl:href(1),previousUrl:href(Math.max(1,page-1)),nextUrl:href(Math.min(last,page+1)),lastUrl:href(last),pages:Array.from({length:Math.min(5,last-start+1)},(_,i)=>({number:start+i,active:start+i===page,url:href(start+i)}))};
}
const date = col => `DATE_FORMAT(${col},'%Y-%m-%dT%H:%i:%sZ')`;
function readPage(admin) { return async(req,res)=> {
    const base=admin?ADM:SUP;
    if(!req.get('HX-Request')) return res.render('index',{title:admin?'DISupplier - Material Requests':'DISupplier - My Storefront',where:base+(req.url.includes('?')?req.url.slice(req.url.indexOf('?')):'')});
    try {
        const id=req.user.supplier_id;
        const search=text(req.query.search).slice(0,150);
        const status=STATUSES.includes(req.query.status)?req.query.status:(admin&&req.query.status===undefined?'Pending':'');
        const size=[25,50,100].includes(Number(req.query.pageSize))?Number(req.query.pageSize):25;
        const n=Number(req.query.page), requested=Number.isSafeInteger(n)&&n>0?n:1;
        const clauses=[],params=[];
        if(!admin){clauses.push('r.supplier_id=?');params.push(id);}
        if(status){clauses.push('r.status=?');params.push(status);}
        if(search){clauses.push('(r.material_name LIKE ? OR r.request_id LIKE ? OR mc.category_name LIKE ?'+(admin?' OR s.supplier_name LIKE ?':'')+')');params.push(...Array(admin?4:3).fill('%'+search+'%'));}
        const from=' FROM material_requests r JOIN material_categories mc ON mc.category_id=r.category_id JOIN suppliers s ON s.supplier_id=r.supplier_id ';
        const where=clauses.length?' WHERE '+clauses.join(' AND '):'';
        const [count]=await run('SELECT COUNT(*) AS total'+from+where,params);
        const pg=pagination(Number(count.total),size,requested,base,{search,status:status||'All',pageSize:size});
        const rows=await run('SELECT r.request_id,r.material_name,r.unit,r.specification,r.status,r.review_note,r.approved_material_id,r.supplier_id,s.supplier_name,mc.category_name,mc.is_active AS category_active,s.is_active AS supplier_active,'+date('r.submitted_at')+' AS submitted_iso,'+date('r.resolved_at')+' AS resolved_iso'+from+where+' ORDER BY r.submitted_at DESC,r.request_id DESC LIMIT ? OFFSET ?',[...params,size,pg.offset]);
        const categories=admin?[]:await run('SELECT category_id,category_name FROM material_categories WHERE is_active=1 ORDER BY category_name,category_id');
        const profile=admin?null:(await run('SELECT supplier_name,supplier_id FROM suppliers WHERE supplier_id=? AND is_active=1',[id]))[0];
        if(!admin&&!profile)return res.status(403).send('Supplier inactive.');
        const code=typeof req.query.notice==='string'&&Object.hasOwn(notices,req.query.notice)?req.query.notice:'';
        return res.render('material-requests/index',{admin,base,profile,categories,search,statuses:[{value:'All',label:'All statuses'},...STATUSES.map(v=>({value:v,label:v}))].map(v=>({...v,selected:v.value===(status||'All')})),pageSizes:[25,50,100].map(v=>({value:v,selected:v===size})),pagination:pg,notice:notices[code],success:successCodes.includes(code),rows:rows.map(r=>({...r,pending:r.status==='Pending',approved:r.status==='Approved',canApprove:r.status==='Pending'&&Number(r.category_active)===1&&Number(r.supplier_active)===1,badge:({Pending:'bg-warning text-dark',Approved:'bg-success',Rejected:'bg-danger',Withdrawn:'bg-secondary'})[r.status]}))});
    } catch(e){console.error('Material requests read:',e.code||e.name);return res.status(500).send('<div class="alert alert-danger mt-4">Unable to load material requests.</div>');}
}; }
supplierRouter.get('/',readPage(false)); adminRouter.get('/',readPage(true));
function mutate(admin,operation) {return async(req,res)=>{
    const base=admin?ADM:SUP;
    try {
        const code=await security.withTransaction(async c=>{
            const actor=await security.lockAuthenticatedUser(c,req);
            if(!(admin?security.isPlatformAdmin(actor):isSupplier(actor))||Number(actor.must_change_password)===1||(!admin&&actor.supplier_id!==req.user.supplier_id))throw security.businessError(403,'Access denied.');
            if(!admin){const [s]=await c.execute('SELECT supplier_id FROM suppliers WHERE supplier_id=? AND is_active=1 FOR UPDATE',[actor.supplier_id]);if(!s.length)throw security.businessError(403,'Supplier inactive.');}
            return operation(c,actor,req.body||{});
        });
        return res.redirect(303,pageUrl(base,{notice:code,status:admin?'All':undefined}));
    }catch(e){if(e.httpStatus)return res.status(e.httpStatus).send('Your session is no longer authorized. Please sign in again.');if(['ER_LOCK_DEADLOCK','ER_LOCK_WAIT_TIMEOUT','ER_DUP_ENTRY'].includes(e.code))return res.redirect(303,pageUrl(base,{notice:'busy'}));console.error('Material request write:',e.code||e.name);return res.status(500).send('Unable to save the material request. Please return to Material Requests and try again.');}
};}
// Compare exact trimmed catalog definitions under the database's case-insensitive collation.
async function duplicateMaterial(c,r){const [rows]=await c.execute('SELECT material_id FROM materials WHERE category_id=? AND TRIM(material_name)=? AND TRIM(unit)=? AND COALESCE(TRIM(specification),\'\')=? LIMIT 1 FOR UPDATE',[r.category_id,r.material_name,r.unit,r.specification||'']);return rows.length>0;}
supplierRouter.post('/submit',mutate(false,async(c,actor,b)=>{
    const r={category_id:text(b.category_id),material_name:text(b.material_name),unit:text(b.unit),specification:text(b.specification)};
    if(!validId(r.category_id)||!r.material_name||r.material_name.length>150||!r.unit||r.unit.length>30||r.specification.length>255)return 'invalid';
    const [cat]=await c.execute('SELECT category_id,is_active FROM material_categories WHERE category_id=? FOR UPDATE',[r.category_id]);
    if(!cat.length||Number(cat[0].is_active)!==1)return 'inactive';
    if(await duplicateMaterial(c,r))return 'duplicate';
    const [existing]=await c.execute('SELECT request_id FROM material_requests WHERE supplier_id=? AND category_id=? AND material_name=? AND unit=? AND COALESCE(specification,\'\')=? AND status=\'Pending\' LIMIT 1 FOR UPDATE',[actor.supplier_id,r.category_id,r.material_name,r.unit,r.specification]);
    if(existing.length)return 'pending';
    const requestId=randomUUID();
    await c.execute('INSERT INTO material_requests (request_id,supplier_id,category_id,material_name,unit,specification,submitted_at) VALUES (?,?,?,?,?,?,UTC_TIMESTAMP())',[requestId,actor.supplier_id,r.category_id,r.material_name,r.unit,r.specification||null]);
    await require('../services/notifications').materialRequest(c,'material_request_submitted',requestId);return 'submitted';
}));
supplierRouter.post('/withdraw',mutate(false,async(c,actor,b)=>{
    if(!validId(b.request_id))return 'invalid';
    const [result]=await c.execute("UPDATE material_requests SET status='Withdrawn',resolved_at=UTC_TIMESTAMP() WHERE request_id=? AND supplier_id=? AND status='Pending'",[b.request_id,actor.supplier_id]);
    return result.affectedRows===1?'withdrawn':'closed';
}));
adminRouter.post('/review',mutate(true,async(c,actor,b)=>{
    const note=text(b.review_note);
    if(!validId(b.request_id)||!['approve','reject'].includes(b.decision)||note.length>500||(b.decision==='reject'&&!note))return 'invalid';
    const [rows]=await c.execute('SELECT request_id,supplier_id,category_id,material_name,unit,specification,status FROM material_requests WHERE request_id=? FOR UPDATE',[b.request_id]);
    const r=rows[0];if(!r||r.status!=='Pending')return 'closed';
    if(b.decision==='reject'){
        await c.execute("UPDATE material_requests SET status='Rejected',review_note=?,reviewed_by=?,resolved_at=UTC_TIMESTAMP() WHERE request_id=? AND status='Pending'",[note,actor.user_id,r.request_id]);
        await require('../services/notifications').materialRequest(c,'material_request_rejected',r.request_id);return 'rejected';
    }
    const [sup]=await c.execute('SELECT supplier_id FROM suppliers WHERE supplier_id=? AND is_active=1 FOR UPDATE',[r.supplier_id]);
    if(!sup.length)return 'closed';
    const [cat]=await c.execute('SELECT category_id,is_active FROM material_categories WHERE category_id=? FOR UPDATE',[r.category_id]);
    if(!cat.length||Number(cat[0].is_active)!==1)return 'inactive';
    if(await duplicateMaterial(c,r))return 'duplicate';
    const id=String(randomInt(10000000,100000000));
    await c.execute('INSERT INTO materials (material_id,category_id,material_name,specification,unit,is_active) VALUES (?,?,?,?,?,1)',[id,r.category_id,r.material_name,r.specification||null,r.unit]);
    const [updated]=await c.execute("UPDATE material_requests SET status='Approved',approved_material_id=?,review_note=?,reviewed_by=?,resolved_at=UTC_TIMESTAMP() WHERE request_id=? AND status='Pending'",[id,note||null,actor.user_id,r.request_id]);
    if(updated.affectedRows!==1)throw security.businessError(409,'Request already resolved.');
    await require('../services/notifications').materialRequest(c,'material_request_approved',r.request_id);
    return 'approved';
}));
module.exports={supplierRouter,adminRouter};
