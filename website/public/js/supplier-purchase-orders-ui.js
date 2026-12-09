'use strict';
(() => {
    const seen = new WeakSet(); const fmt = new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
    function scan() { document.querySelectorAll('#supplier-po-page [data-spo-dismiss], #supplier-po-page time[data-spo-date]').forEach(el => { if (seen.has(el)) return; seen.add(el); if (el.hasAttribute('data-spo-dismiss')) setTimeout(() => el.remove(), 5000); else { const d = new Date(el.dateTime); if (!Number.isNaN(d.getTime())) el.textContent = fmt.format(d); } }); }
    document.addEventListener('submit', e => { if (e.target.matches('#supplier-po-page form[data-spo-confirm]') && !window.confirm('Confirm this purchase order at its agreed price and quantity?')) e.preventDefault(); }, true);
    document.addEventListener('submit', e => { if (e.target.matches('#supplier-po-page form[data-spo-decline]') && !window.confirm('Decline this order and restore its reserved stock? This action cannot be undone.')) e.preventDefault(); }, true);
    function start() { scan(); new MutationObserver(scan).observe(document.body, { childList: true, subtree: true }); } if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true }); else start();
})();
