'use strict';
(() => {
    const toggle=document.getElementById('notice-toggle'),list=document.getElementById('notice-list'),count=document.getElementById('notice-count'),readAll=document.getElementById('notice-read-all');
    if(!toggle||!list||!count||!readAll)return;
    let busy=false,writing=false;
    const localDate=value=>{const d=new Date(value);return Number.isNaN(+d)?value:new Intl.DateTimeFormat('en-GB',{day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit',hour12:false}).format(d);};
    function message(text){const p=document.createElement('p');p.className='text-muted small p-2 mb-0';p.textContent=text;list.replaceChildren(p);}
    async function json(path,options={}){const r=await fetch(path,{credentials:'same-origin',cache:'no-store',headers:{Accept:'application/json'},...options});if(!r.ok||r.redirected||!r.headers.get('content-type')?.includes('application/json'))throw Error('Notification request failed');return r.json();}
    async function refresh(){if(busy||writing||document.hidden)return;busy=true;try{
        const data=await json('/notifications/summary');if(writing)return;
        count.hidden=!data.unread;count.textContent=data.unread>99?'99+':String(data.unread);toggle.setAttribute('aria-label',`Notifications (${data.unread} unread)`);readAll.disabled=!data.unread;
        if(!data.rows.length){message('No notifications yet.');return;}
        const fragment=document.createDocumentFragment();
        for(const n of data.rows){const b=document.createElement('button');b.type='button';b.className='notice-item '+(n.unread?'notice-unread':'');b.dataset.noticeId=n.notification_id;
            const title=document.createElement('strong');title.className='d-block';title.textContent=n.title;
            const detail=document.createElement('span');detail.className='d-block small text-break';detail.textContent=n.message;
            const date=document.createElement('small');date.className='text-muted d-block';date.textContent=localDate(n.created_iso);
            b.append(title,detail,date);fragment.append(b);}
        list.replaceChildren(fragment);
    }catch{message('Notifications unavailable. Reopen to retry.');}finally{busy=false;}}
    async function mutate(path,params){if(writing)return;writing=true;try{const data=await json(path,{method:'POST',body:new URLSearchParams(params)});if(data.link){const target=new URL(data.link,location.origin);if(target.origin===location.origin)location.assign(target.href);return;}}catch{message('Unable to update notifications. Please retry.');}finally{writing=false;await refresh();}}
    list.addEventListener('click',e=>{const b=e.target.closest('[data-notice-id]');if(b)mutate('/notifications/read',{notification_id:b.dataset.noticeId});});
    readAll.addEventListener('click',()=>mutate('/notifications/read-all',{}));
    toggle.addEventListener('show.bs.dropdown',refresh);
    document.addEventListener('visibilitychange',()=>{if(!document.hidden)refresh();});
    function formatTimes(){document.querySelectorAll('time.notice-time').forEach(t=>{t.textContent=localDate(t.dateTime);});}
    document.addEventListener('htmx:after:swap',formatTimes);document.addEventListener('htmx:afterSwap',formatTimes);
    setInterval(()=>{refresh();formatTimes();},30000);refresh();formatTimes();
})();
