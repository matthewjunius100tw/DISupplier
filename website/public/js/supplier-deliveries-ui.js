'use strict';
(() => {
    const seen = new WeakSet(); let queued = false;
    function scan() {
        queued = false; const root = document.querySelector('#supplier-deliveries-page'); if (!root) return;
        root.querySelectorAll('[data-delivery-success]').forEach(el => { if (!seen.has(el)) { seen.add(el); setTimeout(() => el.remove(), 5000); } });
        root.querySelectorAll('[data-shipment-time]').forEach(el => { if (seen.has(el)) return; seen.add(el); const d = new Date(el.dataset.shipmentTime); if (el.dataset.shipmentTime && !Number.isNaN(+d)) el.textContent = new Intl.DateTimeFormat('en-GB', { dateStyle: 'short', timeStyle: 'short' }).format(d); });
    }
    const queue = () => { if (!queued) { queued = true; requestAnimationFrame(scan); } };
    document.addEventListener('change', e => { if (!e.target.matches('[data-shipment-select]')) return; const q = e.target.form.elements.planned_quantity, remain = e.target.selectedOptions[0]?.dataset.remaining; if (remain) { q.max = remain; q.value = remain; } else { q.removeAttribute('max'); q.value = ''; } });
    document.addEventListener('submit', e => { const msg = e.target.dataset?.shipmentConfirm; if (msg && !window.confirm(msg)) e.preventDefault(); });
    new MutationObserver(queue).observe(document.documentElement, { childList: true, subtree: true }); queue();
})();
