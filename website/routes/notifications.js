'use strict';
const express=require('express');
const security=require('../utils/account-security');
const notices=require('../services/notifications');
const router=express.Router();
const BASE='/notifications';
const id=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
router.use((req,res,next)=>{
    res.set('Cache-Control','private, no-store');
    if(notices.scope(req.user).sql==='1=0')return res.status(403).send('Access denied.');
    next();
});
function guard(fn){return async(req,res)=>{try{return await fn(req,res);}catch(e){console.error('Notifications:',e.code||e.name);return res.status(500).send('Unable to load or update notifications.');}};}
router.get('/summary',guard(async(req,res)=>res.json(await notices.list(security.db(),req.user))));
router.get('/',guard(async(req,res)=>{
    const unreadOnly=req.query.filter==='unread';
    const requested=Number(req.query.page),page=Number.isSafeInteger(requested)&&requested>0?Math.min(requested,1000000):1;
    const q=new URLSearchParams({filter:unreadOnly?'unread':'all',page:String(page)});
    if(!req.get('HX-Request'))return res.render('index',{title:'DISupplier - Notifications',where:BASE+'?'+q});
    const result=await notices.list(security.db(),req.user,{limit:25,offset:(page-1)*25,unreadOnly});
    const href=p=>BASE+'?'+new URLSearchParams({filter:unreadOnly?'unread':'all',page:String(p)});
    return res.render('notifications/index',{...result,unreadOnly,hasPrevious:result.page>1,hasNext:result.page<result.last,previousUrl:href(Math.max(1,result.page-1)),nextUrl:href(Math.min(result.last,result.page+1))});
}));
router.post('/read',security.requireSameOrigin,guard(async(req,res)=>{
    const value=req.body?.notification_id;
    if(!id(value))return res.status(400).send('Invalid notification.');
    const link=await security.withTransaction(async c=>{
        const actor=await security.lockAuthenticatedUser(c,req);
        // lockAuthenticatedUser returns the raw account row; use verified role flags from the current request only if unchanged.
        if(actor.role_name!==req.user.role_name||actor.company_id!==req.user.company_id||actor.supplier_id!==req.user.supplier_id||Number(actor.must_change_password)===1)return null;
        const target=await notices.find(c,req.user,value);if(!target)return null;
        await notices.mark(c,req.user,value);return target;
    });
    if(!link)return res.status(404).send('Notification not found.');
    if(req.get('Accept')?.includes('application/json'))return res.json({link});
    return res.redirect(303,req.body.open==='1'?link:BASE);
}));
router.post('/read-all',security.requireSameOrigin,guard(async(req,res)=>{
    const ok=await security.withTransaction(async c=>{
        const actor=await security.lockAuthenticatedUser(c,req);
        if(actor.role_name!==req.user.role_name||actor.company_id!==req.user.company_id||actor.supplier_id!==req.user.supplier_id||Number(actor.must_change_password)===1)return false;
        await notices.mark(c,req.user,null);return true;
    });
    if(!ok)return res.status(403).send('Access denied.');
    if(req.get('Accept')?.includes('application/json'))return res.json({ok:true});
    return res.redirect(303,BASE);
}));
router.use((req,res)=>res.status(404).send('Notification page not found.'));
module.exports=router;
