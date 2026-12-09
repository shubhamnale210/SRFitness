// Progressive enhancement only: every page works without this file.
(() => {
  // Mobile navigation toggle. Without JS the menu stays visible.
  const toggle = document.querySelector('[data-nav-toggle]');
  const nav = document.getElementById('sidebar');
  if (toggle && nav) {
    const mq = window.matchMedia('(max-width: 900px)');
    const apply = () => {
      if (mq.matches) {
        toggle.hidden = false;
        if (toggle.getAttribute('aria-expanded') !== 'true') nav.dataset.collapsed = 'true';
      } else {
        toggle.hidden = true;
        delete nav.dataset.collapsed;
      }
    };
    toggle.addEventListener('click', () => {
      const open = toggle.getAttribute('aria-expanded') === 'true';
      toggle.setAttribute('aria-expanded', String(!open));
      nav.dataset.collapsed = String(open);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && toggle.getAttribute('aria-expanded') === 'true') {
        toggle.click();
        toggle.focus();
      }
    });
    mq.addEventListener('change', apply);
    apply();
  }

  // "/" focuses member search unless typing in a field.
  document.addEventListener('keydown', (e) => {
    if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target;
    if (t.closest('input, textarea, select, [contenteditable]')) return;
    const s = document.getElementById('global-search');
    if (s) { e.preventDefault(); s.focus(); s.select(); }
  });

  // "Select all on this page" checkboxes (hidden without JS).
  document.querySelectorAll('[data-select-all]').forEach((all) => {
    const name = all.dataset.selectAll;
    const boxes = [...all.form?.querySelectorAll(`input[type=checkbox][name="${name}"]`) ?? document.querySelectorAll(`input[type=checkbox][name="${name}"]`)];
    all.hidden = false;
    const sync = () => {
      const n = boxes.filter((b) => b.checked).length;
      all.checked = n === boxes.length && n > 0;
      all.indeterminate = n > 0 && n < boxes.length;
    };
    all.addEventListener('change', () => { boxes.forEach((b) => { b.checked = all.checked; }); sync(); });
    boxes.forEach((b) => b.addEventListener('change', sync));
  });

  // Print buttons are hidden until JS can make them work.
  document.querySelectorAll('[data-print]').forEach((b) => {
    b.hidden = false;
    b.addEventListener('click', () => window.print());
  });

  // Move focus to an error summary so screen readers announce it.
  const summary = document.querySelector('[data-autofocus]');
  if (summary) summary.focus();

  // Confirmation for destructive buttons (server also requires confirmation fields).
  document.addEventListener('submit', (e) => {
    const msg = e.submitter?.dataset.confirm || e.target.dataset.confirm;
    if (msg && !window.confirm(msg)) e.preventDefault();
  });

  // Live payment summary on membership forms: fee − discount = due; due − paid = balance.
  const form = document.querySelector('[data-membership-form]');
  if (form) {
    const fmt = new Intl.NumberFormat('en-IN');
    const $ = (n) => form.querySelector(`[name="${n}"]`);
    const out = (k, v) => { const el = form.querySelector(`[data-out="${k}"]`); if (el) el.textContent = v; };
    const plans = JSON.parse(form.dataset.plans || '[]');
    const addMonths = (iso, m) => {
      const d = new Date(iso + 'T00:00:00Z'); const day = d.getUTCDate();
      d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + m);
      const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
      d.setUTCDate(Math.min(day, last)); return d;
    };
    // Same format as the server ('6 Sep 2026'); browser locales vary ('Sept').
    const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const fmtDate = (d) => `${d.getUTCDate()} ${MON[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
    let lastPlan = $('plan_id')?.value ?? form.querySelector('[name="plan_id"]:checked')?.value;
    const update = () => {
      const planId = form.querySelector('[name="plan_id"]:checked')?.value ?? $('plan_id')?.value;
      const plan = plans.find((p) => String(p.id) === String(planId));
      const feeEl = $('fee');
      if (plan && feeEl && planId !== lastPlan) { feeEl.value = plan.fee; lastPlan = planId; }
      const fee = Number(feeEl?.value || 0), disc = Number($('discount')?.value || 0), paid = Number($('amount_paid')?.value || 0);
      const due = Math.max(fee - disc, 0);
      out('due', '₹' + fmt.format(due));
      out('paid', '₹' + fmt.format(paid));
      out('balance', '₹' + fmt.format(Math.max(due - paid, 0)));
      const start = form.dataset.fixedStart || $('start_date')?.value;
      if (plan && start && /^\d{4}-\d{2}-\d{2}$/.test(start)) {
        const s = new Date(start + 'T00:00:00Z');
        const end = plan.months ? addMonths(start, plan.months) : new Date(s.getTime() + plan.days * 864e5);
        end.setUTCDate(end.getUTCDate() - 1);
        out('start', fmtDate(s)); out('end', fmtDate(end));
      }
      const ref = form.querySelector('[data-ref-field]');
      const method = form.querySelector('[name="method"]:checked')?.value ?? $('method')?.value;
      if (ref) ref.hidden = method === 'cash';
    };
    form.addEventListener('input', update);
    form.addEventListener('change', update);
    update();
  }
})();
