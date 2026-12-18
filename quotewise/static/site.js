/* Quotewise site: the three free tools. Runs only in the browser and sends nothing. */
(function () {
  'use strict';
  const R = window.RULES_BUNDLED;
  const Inv = window.Invoice;
  const $ = (s, el) => (el || document).querySelector(s);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const num = (v) => { const n = parseFloat(String(v).replace(/[^0-9.]/g, '')); return isFinite(n) ? n : 0; };

  // AU tax invoice checker
  const au = $('#auCheck');
  if (au) {
    const run = () => {
      const f = au.elements;
      const reg = f.registered.checked;
      const total = num(f.total.value);
      const miss = [], warn = [];
      const tax = R.countries.AU.tax;
      if (!reg) {
        if (f.title.checked) miss.push('Remove the words “tax invoice”: you’re not registered for GST, so issue a standard invoice.');
        if (f.gst.checked) miss.push('Don’t charge or show GST while you’re not registered.');
      } else {
        if (!f.title.checked) miss.push('Show that it is a tax invoice (the words “Tax invoice”).');
        if (!f.seller.checked) miss.push('Your business name (seller’s identity).');
        const abn = f.abn.value.trim();
        if (!abn) miss.push('Your ABN.');
        else if (!Inv.abnValid(abn)) warn.push('That ABN doesn’t pass the ABN check digits. Check it on the ABN Lookup.');
        if (!f.date.checked) miss.push('The date it was issued.');
        if (!f.desc.checked) miss.push('A brief description of what you sold, with the quantity and price.');
        if (!f.gst.checked) miss.push('The GST amount, or “Total price includes GST” (only when GST is exactly 1/11 of the total).');
        if (!f.taxable.checked) warn.push('If any item is GST-free, the invoice must show which items are taxable.');
        if (total >= tax.buyerIdentityFrom && !f.buyer.checked) miss.push(`The buyer’s identity or ABN (the sale is $1,000 or more).`);
      }
      const ok = !miss.length;
      $('#auResult').innerHTML = `<p class="${ok ? 'ok' : 'bad'}">${ok ? (reg ? 'Everything on the ATO’s list is ticked.' : 'A standard invoice is right for you.') : 'Missing:'}</p>` +
        (miss.length ? `<ul>${miss.map((m) => `<li>${esc(m)}</li>`).join('')}</ul>` : '') +
        (warn.length ? `<p>Also check:</p><ul>${warn.map((m) => `<li>${esc(m)}</li>`).join('')}</ul>` : '') +
        (reg && total > 0 && total <= tax.noInvoiceNeededUpTo ? `<p class="fine">At $${tax.noInvoiceNeededUpTo.toFixed(2)} or less you don’t have to give a tax invoice when asked, but you can.</p>` : '');
    };
    au.addEventListener('input', run); au.addEventListener('change', run); run();
  }

  // NZ taxable supply information
  const nz = $('#nzCheck');
  if (nz) {
    const run = () => {
      const total = num(nz.elements.total.value);
      const reg = nz.elements.buyerReg.checked;
      const items = ['Your name or trade name', 'The date of the invoice (or the time of supply)', 'A description of the goods or services'];
      let tier;
      if (total <= 200) { tier = '$200 or less'; items.push('The amount paid'); }
      else {
        tier = total <= 1000 ? 'More than $200, up to $1,000' : 'More than $1,000';
        items.push('Your GST number', 'Either the GST-exclusive amount, the GST and the GST-inclusive amount, or the GST-inclusive amount with a statement that GST is included (only if every item is standard-rated)');
        if (total > 1000 && reg) items.push('The buyer’s name', 'At least one of the buyer’s address, phone number, email, trading name, NZBN, or website');
      }
      $('#nzResult').innerHTML = `<p class="ok">${esc(tier)}: show</p><ul>${items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>` +
        (total > 1000 && !reg ? '<p class="fine">The buyer details are needed when the buyer is GST registered. Adding them anyway does no harm.</p>' : '') +
        (total > 200 ? '<p class="fine">Give this to a GST-registered buyer within 28 days if they ask.</p>' : '');
    };
    nz.addEventListener('input', run); nz.addEventListener('change', run); run();
  }

  // GST calculator
  const g = $('#gstCalc');
  if (g) {
    const run = () => {
      const f = g.elements;
      const custom = f.rate.value === 'custom';
      $('.custom', g).hidden = !custom;
      const rate = custom ? num(f.custom.value) : num(f.rate.value);
      const cents = Math.round(num(f.amount.value) * 100);
      let ex, tax, inc;
      if (f.mode.value === 'add') { ex = cents; tax = Math.round((cents * rate) / 100); inc = ex + tax; }
      else { inc = cents; tax = Math.round((cents * rate) / (100 + rate)); ex = inc - tax; }
      const m = (c) => (c / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      $('#gstResult').innerHTML = `<dt>Before tax</dt><dd>${m(ex)}</dd><dt>Tax (${esc(rate)}%)</dt><dd>${m(tax)}</dd><dt>Including tax</dt><dd><b>${m(inc)}</b></dd>`;
    };
    g.addEventListener('input', run); g.addEventListener('change', run); run();
  }

})();
