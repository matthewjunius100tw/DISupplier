// Dismiss successful storefront and profile notifications, including HTMX swaps.
(() => {
    const scheduled = new WeakSet();
    const scrolled = new WeakSet();
    // The edit anchor is not in the initial shell HTML; HTMX loads it later.
    function scrollToEdit() {
        const edit = document.querySelector('#supplier-storefront #storefront-edit');
        if (!edit || scrolled.has(edit)) return;
        scrolled.add(edit);
        // Allow the HTMX swap and settle phase to finish before positioning the row.
        setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(() => {
            if (!edit.isConnected) return;
            const row = edit.closest('tr');
            const selected = row && row.previousElementSibling;
            const target = selected || edit;
            const top = Math.max(0, window.scrollY + target.getBoundingClientRect().top - 24);
            window.scrollTo({ top, behavior: 'instant' });
        })), 100);
    }
    document.addEventListener('submit', event => {
        if (event.target.matches('#supplier-storefront form[data-storefront-remove]') &&
            !window.confirm('Remove this material from your storefront? Its price and available stock listing will be deleted. You can add it again later.')) {
            event.preventDefault();
        }
    }, true);
    const selector = '#supplier-storefront .alert-success[data-storefront-dismiss], ' +
        '#supplier-company-profile .alert-success[data-storefront-dismiss]';
    function scan() {
        scrollToEdit();
        document.querySelectorAll(selector).forEach(notification => {
            if (scheduled.has(notification)) return;
            scheduled.add(notification);
            setTimeout(() => notification.remove(), 5000);
        });
    }
    function start() {
        scan();
        new MutationObserver(scan).observe(document.body, { childList: true, subtree: true });
    }
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', start, { once: true });
    } else start();
})();
