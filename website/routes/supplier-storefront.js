'use strict';
const express = require('express');
const { randomUUID } = require('node:crypto');
const security = require('../utils/account-security');
const { SUPPLIER } = require('../utils/permissions');
const router = express.Router();
const profileRouter = express.Router();
const BASE = '/supplier/storefront';
const PROFILE = '/supplier/company-profile';
const messages = {
    added: 'Material added to your storefront.', saved: 'Listing updated successfully.',
    profile: 'Public company profile updated.', duplicate: 'This material is already in your storefront. Edit the existing listing instead.',
    invalid: 'Please enter valid prices, quantities and required information.',
    inactive: 'This catalog material or category is inactive. You cannot enable this listing.',
    stale: 'The listing has changed since you opened it (possibly due to a purchase order). Review the current stock and try again.',
    missing: 'The selected material or listing is not available.',
    removed: 'Material removed from your storefront.',
    referenced: 'This listing is linked to a purchase order or another record. Disable it instead to preserve the order history.',
    busy: 'The listing is being used by another operation. Please try again.'
};
const tabs = ['materials', 'catalog', 'preview'];
const text = (v, n) => typeof v === 'string' ? v.trim().slice(0,n) : '';
const validId = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,36}$/.test(v);
function url(params = {}) {
    const q = new URLSearchParams();
    for (const [k,v] of Object.entries(params)) if (v !== '' && v !== undefined && v !== null) q.set(k,String(v));
    return BASE + (q.size ? '?' + q.toString() : '');
}
function decimal(v, scale, digits) {
    if (typeof v !== 'string' || !new RegExp('^\\d{1,'+digits+'}(?:\\.\\d{1,'+scale+'})?$').test(v.trim())) return null;
    const [a,b=''] = v.trim().split('.');
    return a.replace(/^0+(?=\d)/,'') + '.' + b.padEnd(scale,'0');
}
function values(body) {
    const price = decimal(body.unit_price,2,13);
    const quantity = decimal(body.available_quantity,3,12);
    if (price === null || quantity === null || !['0','1'].includes(body.is_available)) return null;
    return { price, quantity, enabled: Number(body.is_available) };
}
function snapshot(v) { return v == null ? '~' : String(v); }
function display(v, scale) { return v == null ? 'N/A' : Number(v).toLocaleString('en-US', { maximumFractionDigits:scale, minimumFractionDigits: scale === 2 ? 2 : 0 }); }
function present(r) {
    const enabled = Number(r.is_available) === 1;
    const active = Number(r.material_active) === 1;
    let label = 'Unavailable', badge = 'bg-secondary';
    if (!active) label = 'Catalog inactive';
    else if (enabled && r.available_quantity != null && Number(r.available_quantity) === 0) { label = 'Out of Stock'; badge = 'bg-warning text-dark'; }
    else if (enabled && r.unit_price != null && Number(r.available_quantity) > 0) { label = 'Available'; badge = 'bg-success'; }
    else if (r.is_available == null || r.unit_price == null || r.available_quantity == null) label = 'Unconfirmed';
    return {...r, enabled, active, label, badge, priceDisplay:display(r.unit_price,2), quantityDisplay:display(r.available_quantity,3), priceSnapshot:snapshot(r.unit_price), quantitySnapshot:snapshot(r.available_quantity), availabilitySnapshot:snapshot(r.is_available)};
}
function owns(req) { return req.user && req.user.role_name === SUPPLIER && req.user.is_supplier && req.user.company_id === null && !!req.user.supplier_id; }
function requireSupplier(req,res,next) {
    if (!owns(req)) return res.status(403).send('Supplier access required.');
    res.set('Cache-Control','no-store');
    if (['GET','HEAD'].includes(req.method)) return next();
    return security.requireSameOrigin(req,res,next);
}
router.use(requireSupplier);
profileRouter.use(requireSupplier);
const query = async (sql,params=[]) => (await security.db().execute(sql,params))[0];
const profileSql = 'SELECT supplier_id,supplier_name,email,phone,address,website FROM suppliers WHERE supplier_id=? AND is_active=1';
const listingFrom = ' FROM supplier_materials sm JOIN materials m ON m.material_id=sm.material_id JOIN material_categories mc ON mc.category_id=m.category_id ';
const catalogFrom = ' FROM materials m JOIN material_categories mc ON mc.category_id=m.category_id ';
function options(items, selected) { return items.map(x=>({...x,selected:String(x.value)===String(selected)})); }
function pageInfo(total,size,requested,base) {
    const last = Math.max(1,Math.ceil(total/size));
    const page = Math.min(last,Math.max(1,requested));
    const start = Math.max(1,Math.min(page-2,last-4));
    const make = n => url({...base,page:n});
    return {page,size,offset:(page-1)*size,total,startRecord:total?(page-1)*size+1:0,endRecord:Math.min(total,page*size),firstUrl:make(1),prevUrl:make(Math.max(1,page-1)),nextUrl:make(Math.min(last,page+1)),lastUrl:make(last),atFirst:page===1,atLast:page===last,pages:Array.from({length:Math.min(5,last-start+1)},(_,i)=>({number:start+i,active:start+i===page,href:make(start+i)}))};
}
router.get('/',async (req,res) => {
    // Full-page navigation uses the same operational shell as the existing dashboard.
    if (!req.get('HX-Request')) return res.render('index',{title:'DISupplier - My Storefront',where:BASE+(req.url.includes('?')?req.url.slice(req.url.indexOf('?')):'')});
    try {
        const id=req.user.supplier_id;
        const tab=tabs.includes(req.query.tab)?req.query.tab:'materials';
        const search=text(req.query.search,150), category=text(req.query.category,36);
        const status=['available','out','disabled','inactive'].includes(req.query.status)?req.query.status:'';
        const size=[25,50,100].includes(Number(req.query.pageSize))?Number(req.query.pageSize):25;
        const requested=Number(req.query.page); const page=Number.isSafeInteger(requested)&&requested>0?requested:1;
        const [profile]=await query(profileSql,[id]);
        if (!profile) return res.status(403).send('Supplier inactive.');
        const state={tab,search,category,status:tab==='materials'?status:'',pageSize:size};
        const notice=typeof req.query.notice==='string' && Object.hasOwn(messages,req.query.notice)?req.query.notice:'';
        const data={profile,tab,search,category,status,notice:messages[notice],success:['added','saved','profile','removed'].includes(notice),isMaterials:tab==='materials',isCatalog:tab==='catalog',isPreview:tab==='preview',tabs:[['materials','My Materials'],['catalog','Add Existing Material'],['preview','Storefront Preview']].map(([key,label])=>({label,href:url({tab:key}),active:key===tab})),pageSizes:options([25,50,100].map(value=>({value,label:value})),size),statuses:options([{value:'',label:'All statuses'},{value:'available',label:'Available'},{value:'out',label:'Out of Stock'},{value:'disabled',label:'Unavailable / Unconfirmed'},{value:'inactive',label:'Catalog inactive'}],status)};
        const isCatalog=tab==='catalog';
        const conditions=isCatalog?['m.is_active=1','mc.is_active=1','NOT EXISTS (SELECT 1 FROM supplier_materials existing WHERE existing.supplier_id=? AND existing.material_id=m.material_id)']:['sm.supplier_id=?'];
        const params=[id];
        if (tab==='preview') conditions.push('m.is_active=1'); // matches the buyer storefront
        if (search) {conditions.push('(m.material_name LIKE ? OR m.material_id LIKE ? OR mc.category_name LIKE ?)');params.push(...Array(3).fill('%'+search+'%'));}
        if (category) {conditions.push('m.category_id=?');params.push(category);}
        if(tab==='materials') {
            if(status==='available') conditions.push('m.is_active=1 AND sm.is_available=1 AND sm.available_quantity>0 AND sm.unit_price IS NOT NULL');
            if(status==='out') conditions.push('m.is_active=1 AND sm.is_available=1 AND sm.available_quantity=0');
            if(status==='disabled') conditions.push('m.is_active=1 AND (COALESCE(sm.is_available,0)<>1 OR sm.available_quantity IS NULL OR (sm.unit_price IS NULL AND sm.available_quantity<>0))');
            if(status==='inactive') conditions.push('m.is_active<>1');
        }
        const from=isCatalog?catalogFrom:listingFrom;
        const where=' WHERE '+conditions.join(' AND ');
        const [count]=await query('SELECT COUNT(*) AS total'+from+where,params);
        const pagination=pageInfo(Number(count.total),size,page,state);
        const fields='m.material_id,m.material_name,m.specification,m.unit,m.is_active AS material_active,mc.category_name,mc.is_active AS category_active';
        const rows=await query('SELECT '+fields+(isCatalog?'':',sm.supplier_material_id,sm.unit_price,sm.available_quantity,sm.is_available'+(tab==='materials'?', EXISTS (SELECT 1 FROM purchase_order_items poi WHERE poi.supplier_material_id=sm.supplier_material_id) AS has_orders':''))+from+where+' ORDER BY m.material_name,m.material_id'+(isCatalog?'':',sm.supplier_material_id')+' LIMIT ? OFFSET ?',[...params,size,pagination.offset]);
        const categories=await query('SELECT category_id AS value,category_name AS label FROM material_categories'+(isCatalog?' WHERE is_active=1':'')+' ORDER BY category_name');
        const edit=validId(req.query.edit)?req.query.edit:'';
        data.rows=rows.map(r=>{const row=isCatalog?r:present(r);const key=isCatalog?r.material_id:r.supplier_material_id;return {...row,hasOrders:Number(r.has_orders)===1,editing:tab!=='preview'&&edit===key,editUrl:url({...state,page:pagination.page,edit:key})+'#storefront-edit',cancelUrl:url({...state,page:pagination.page})};});
        data.categories=options(categories,category);
        // Adapt existing page metadata to the shared DISupplier pagination partial.
        data.pagination={...pagination,
            hasPrevious:!pagination.atFirst,
            hasNext:!pagination.atLast,
            previousUrl:pagination.prevUrl,
            pages:pagination.pages.map(p=>({...p,url:p.href}))
        };
        return res.render('supplier-storefront/index',data);
    } catch(e) {console.error('Storefront read failed:',e.code||e.name);return res.status(500).send('<div class="alert alert-danger mt-4">Unable to load your storefront.</div>');}
});
profileRouter.get('/',async (req,res) => {
    if (!req.get('HX-Request')) return res.render('index',{title:'DISupplier - Company Profile',where:PROFILE+(req.url.includes('?')?req.url.slice(req.url.indexOf('?')):'')});
    try {
        const [profile]=await query(profileSql,[req.user.supplier_id]);
        if (!profile) return res.status(403).send('Supplier inactive.');
        const notice=typeof req.query.notice==='string' && Object.hasOwn(messages,req.query.notice)?req.query.notice:'';
        return res.render('supplier-storefront/profile',{profile,notice:messages[notice],success:notice==='profile'});
    } catch(e) {console.error('Company profile read failed:',e.code||e.name);return res.status(500).send('<div class="alert alert-danger mt-4">Unable to load your company profile.</div>');}
});
function mutationUrl(tab,notice,req) {
    if(tab==='profile') return PROFILE+'?'+new URLSearchParams({notice}).toString();
    if(req && req.path==='/remove') {
        const b=req.body||{};
        const page=Number(b.return_page),size=Number(b.return_size);
        return url({tab:'materials',search:text(b.return_search,150),category:text(b.return_category,36),
            status:['available','out','disabled','inactive'].includes(b.return_status)?b.return_status:'',
            pageSize:[25,50,100].includes(size)?size:25,page:Number.isSafeInteger(page)&&page>0?page:1,notice});
    }
    return url({tab:notice==='added'?'materials':tab,notice});
}
async function mutate(req,res,tab,operation) {
    try {
        const notice=await security.withTransaction(async c=>{
            const actor=await security.lockAuthenticatedUser(c,req);
            if (!actor || actor.role_name!==SUPPLIER || actor.company_id!==null || actor.supplier_id!==req.user.supplier_id || Number(actor.must_change_password)===1) throw security.businessError(403,'Supplier access required.');
            const [suppliers]=await c.execute('SELECT supplier_id FROM suppliers WHERE supplier_id=? AND is_active=1 FOR UPDATE',[actor.supplier_id]);
            if(!suppliers.length) throw security.businessError(403,'Supplier inactive.');
            return operation(c,actor.supplier_id);
        });
        return res.redirect(303,mutationUrl(tab,notice,req));
    } catch(e) {
        if(e.httpStatus) return res.status(e.httpStatus).send('Your session is no longer authorized. Please sign in again.');
        if(e.code==='ER_DUP_ENTRY') return res.redirect(303,mutationUrl(tab,'duplicate',req));
        if(req.path==='/remove' && ['ER_ROW_IS_REFERENCED','ER_ROW_IS_REFERENCED_2'].includes(e.code)) return res.redirect(303,mutationUrl(tab,'referenced',req));
        if(req.path==='/remove' && ['ER_LOCK_DEADLOCK','ER_LOCK_WAIT_TIMEOUT'].includes(e.code)) return res.redirect(303,mutationUrl(tab,'busy',req));
        console.error('Storefront write failed:',e.code||e.name);
        return res.status(500).send('Unable to save the storefront change. Return to My Storefront and try again.');
    }
}
router.post('/add',(req,res)=>mutate(req,res,'catalog',async(c,id)=>{
    const body=req.body || {}; const v=values(body);const material=body.material_id;
    if(!v||!validId(material)) return 'invalid';
    const [found]=await c.execute('SELECT m.material_id,m.is_active,mc.is_active AS category_active FROM materials m JOIN material_categories mc ON mc.category_id=m.category_id WHERE m.material_id=? FOR UPDATE',[material]);
    if(!found.length) return 'missing';
    if(Number(found[0].is_active)!==1||Number(found[0].category_active)!==1) return 'inactive';
    const [existing]=await c.execute('SELECT supplier_material_id FROM supplier_materials WHERE supplier_id=? AND material_id=? FOR UPDATE',[id,material]);
    if(existing.length) return 'duplicate';
    await c.execute('INSERT INTO supplier_materials (supplier_material_id,supplier_id,material_id,unit_price,available_quantity,is_available) VALUES (?,?,?,?,?,?)',[randomUUID(),id,material,v.price,v.quantity,v.enabled]);
    return 'added';
}));
router.post('/update',(req,res)=>mutate(req,res,'materials',async(c,id)=>{
    const body=req.body || {}; const v=values(body), listing=body.listing_id;
    if(!v||!validId(listing)) return 'invalid';
    const [rows]=await c.execute('SELECT sm.unit_price,sm.available_quantity,sm.is_available,m.is_active AS material_active,mc.is_active AS category_active'+listingFrom+' WHERE sm.supplier_material_id=? AND sm.supplier_id=? FOR UPDATE',[listing,id]);
    if(!rows.length) return 'missing';
    const r=rows[0];
    if(snapshot(r.unit_price)!==body.original_price||snapshot(r.available_quantity)!==body.original_quantity||snapshot(r.is_available)!==body.original_availability) return 'stale';
    if(v.enabled&&(Number(r.material_active)!==1||Number(r.category_active)!==1)) return 'inactive';
    await c.execute('UPDATE supplier_materials SET unit_price=?,available_quantity=?,is_available=? WHERE supplier_material_id=? AND supplier_id=?',[v.price,v.quantity,v.enabled,listing,id]);
    return 'saved';
}));
// Remove an unused supplier listing, never the shared catalog material.
router.post('/remove',(req,res)=>mutate(req,res,'materials',async(c,id)=>{
    const listing=(req.body||{}).listing_id;
    if(!validId(listing)) return 'invalid';
    const [owned]=await c.execute('SELECT supplier_material_id FROM supplier_materials WHERE supplier_material_id=? AND supplier_id=? FOR UPDATE',[listing,id]);
    if(owned.length!==1) return 'missing';
    // Locking read includes draft and historical POs, even if the foreign key allows SET NULL.
    const [linked]=await c.execute('SELECT supplier_material_id FROM purchase_order_items WHERE supplier_material_id=? LIMIT 1 FOR UPDATE',[listing]);
    if(linked.length) return 'referenced';
    const [result]=await c.execute('DELETE FROM supplier_materials WHERE supplier_material_id=? AND supplier_id=?',[listing,id]);
    return result.affectedRows===1?'removed':'missing';
}));
profileRouter.post('/',(req,res)=>mutate(req,res,'profile',async(c,id)=>{
    const {email,phone,address,website}=req.body || {};
    if (![email,phone,address,website].every(v=>typeof v==='string')) return 'invalid';
    if(email.trim().length>255||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())||!phone.trim()||phone.trim().length>30||!address.trim()||address.trim().length>4000||website.trim().length>255) return 'invalid';
    if(website.trim()) {try {if(!['http:','https:'].includes(new URL(website.trim()).protocol)) return 'invalid';}catch{return 'invalid';}}
    await c.execute('UPDATE suppliers SET email=?,phone=?,address=?,website=? WHERE supplier_id=?',[email.trim(),phone.trim(),address.trim(),website.trim()||null,id]);
    return 'profile';
}));
module.exports=router;
module.exports.profileRouter=profileRouter;
