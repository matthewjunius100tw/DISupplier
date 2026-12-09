'use strict';
(() => {
    const seen = new WeakSet();
    const fmt = new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
    function scan() {
        document.querySelectorAll('#material-requests-page [data-mr-dismiss], #material-requests-page time[data-mr-date]').forEach(el => {
            if (seen.has(el)) return; seen.add(el);
            if (el.hasAttribute('data-mr-dismiss')) setTimeout(() => el.remove(), 5000);
            else { const d = new Date(el.dateTime); if (!Number.isNaN(d.getTime())) el.textContent = fmt.format(d); }
        });
    }
    document.addEventListener('submit', e => {
        const f = e.target;
        if (f.matches('#material-requests-page [data-mr-confirm-withdraw]') && !window.confirm('Withdraw this pending material request?')) e.preventDefault();
        if (f.matches('#material-requests-page [data-mr-confirm-review]')) {
            const decision = e.submitter?.value;
            if (decision === 'reject' && !f.elements.review_note.value.trim()) { e.preventDefault(); f.elements.review_note.focus(); window.alert('Please enter a rejection reason.'); return; }
            if (decision === 'approve' && !window.confirm('Approve this request and add the material to the global catalog?')) e.preventDefault();
            if (decision === 'reject' && !window.confirm('Reject this material request?')) e.preventDefault();
        }
    }, true);
    function start() { scan(); new MutationObserver(scan).observe(document.body, { childList: true, subtree: true }); }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true }); else start();
})();
