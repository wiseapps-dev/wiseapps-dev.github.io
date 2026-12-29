/*
 * invoice.js: totals, the country checks, numbering and dates. No DOM, no network.
 *
 * Money is worked in whole cents. A line is { qty, desc, unit, price, taxable } where price is
 * the unit price as entered (GST-inclusive when profile.pricesIncludeTax, AU/NZ only).
 *
 * profile: { country: 'AU'|'NZ'|'US'|'CA', name, taxId, registered, address, email, phone,
 *            payment, termsDays, pricesIncludeTax, taxLines: [{ key, label, rate }] (US/CA, rate in %) }
 * doc:     { type: 'quote'|'invoice', number, issueDate 'YYYY-MM-DD', dueDate, client: { name,
 *            address, email, phone, taxId, tradingName, website, registered }, lines, notes,
 *            discount, deposit (quotes), kind: 'deposit'|'final' (invoices made from a quote's deposit) }
 *
 * Discounts: { type: 'percent'|'amount', value } on a line (line.discount, off that line's amount)
 * and on the whole document (doc.discount, off the subtotal after line discounts). Tax is always
 * worked on the discounted amounts: AU/NZ GST on the discounted price, US/CA sales tax on the
 * discounted taxable subtotal. A whole-document discount is shared between taxable and tax-free
 * lines in proportion to their amounts, so only the taxable share reduces the tax.
 *
 * Deposits (quotes): doc.deposit = { type: 'percent'|'amount', value } of the quote total
 * (including tax). depositInvoice() makes an invoice for that amount with the tax split in the
 * same proportions as the quote; finalInvoice() makes the invoice for the whole job that takes off
 * the deposit invoice(s) and shows the balance due. The final invoice's total and tax are the
 * balance's, so the deposit and the final invoice together add up to the job, never twice.
 *
 * The rules come from rules.json (see rules.js); each check names its source there.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Invoice = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  const cents = (x) => Math.round((Number(x) || 0) * 100 + (x >= 0 ? 1e-7 : -1e-7));
  // half-up to the cent, without float noise (e.g. 1234.5 stored as 1234.4999...)
  const round = (x) => Math.round(x + (x >= 0 ? 1e-6 : -1e-6));
  const lineCents = (l) => round((Number(l.qty) || 0) * cents(l.price));
  const isTaxable = (l) => l.taxable !== false;
  const blank = (s) => !String(s == null ? '' : s).trim();

  // A discount or deposit { type: 'percent'|'amount', value } -> a clean copy, or null when it is empty.
  function normalisePart(x) {
    if (!x || typeof x !== 'object') return null;
    const type = x.type === 'amount' ? 'amount' : 'percent';
    let value = typeof x.value === 'number' ? x.value : Number(String(x.value == null ? '' : x.value).replace(/[^0-9.\-]/g, ''));
    if (!(value > 0)) return null;
    if (type === 'percent') value = Math.min(value, 100);
    return { type, value };
  }
  // cents taken off `base` (never more than base, never below zero)
  function partCents(base, x) {
    const p = normalisePart(x);
    if (!p || !(base > 0)) return 0;
    const c = p.type === 'amount' ? cents(p.value) : round((base * p.value) / 100);
    return Math.max(0, Math.min(c, base));
  }

  function usesGst(profile) {
    return (profile.country === 'AU' || profile.country === 'NZ') && !!profile.registered;
  }

  /*
   * totals -> { lines: [{ gross, discount, amount, taxable }], subtotal, discount, discountRate,
   *             net, tax, total, taxLines: [{ label, rate, amount }], inclusive, allTaxable,
   *             deposit (quotes asking for one), job + deposits (final invoices) }
   * all in cents. AU/NZ: one GST line at the rules rate (none when not registered).
   * US/CA: the user's optional lines (sales tax; GST/HST and PST/QST), on taxable lines, prices ex tax.
   * subtotal is after line discounts and before the document discount; net/tax/total are after both.
   */
  function totals(doc, profile, rules) {
    if (doc.kind === 'deposit' && doc.deposit && doc.deposit.amount != null) return depositTotals(doc, profile, rules);
    const out = jobTotals(doc, profile, rules);
    if (doc.type === 'quote') {
      const dep = partCents(out.total, doc.deposit);
      if (dep > 0) out.deposit = dep;
    }
    if (doc.kind === 'final' && Array.isArray(doc.deposits) && doc.deposits.length) return lessDeposits(out, doc.deposits);
    return out;
  }

  function jobTotals(doc, profile, rules) {
    const c = rules.countries[profile.country];
    const lines = (doc.lines || []).map((l) => {
      const gross = lineCents(l);
      const discount = partCents(gross, l.discount);
      return { gross, discount, amount: gross - discount, taxable: isTaxable(l) };
    });
    const subtotal = lines.reduce((a, l) => a + l.amount, 0);
    const discount = partCents(subtotal, doc.discount);
    const dp = normalisePart(doc.discount);
    const taxableBefore = lines.filter((l) => l.taxable).reduce((a, l) => a + l.amount, 0);
    // the whole-document discount, shared in proportion: only the taxable share lowers the tax
    const taxableDisc = discount && subtotal > 0 ? Math.min(discount, round((discount * taxableBefore) / subtotal)) : 0;
    const taxableSum = taxableBefore - taxableDisc;
    const sum = subtotal - discount;
    const allTaxable = lines.length > 0 && lines.every((l) => l.taxable);
    const out = { lines, subtotal, discount, discountRate: discount && dp && dp.type === 'percent' ? dp.value : null,
      lineDiscount: lines.reduce((a, l) => a + l.discount, 0), taxableSum,
      net: sum, tax: 0, total: sum, taxLines: [], inclusive: false, allTaxable };
    if (usesGst(profile)) {
      const rate = c.tax.rate;
      if (profile.pricesIncludeTax) {
        const tax = round((taxableSum * rate) / (1 + rate));
        Object.assign(out, { tax, net: sum - tax, total: sum, inclusive: true });
      } else {
        const tax = round(taxableSum * rate);
        Object.assign(out, { tax, net: sum, total: sum + tax });
      }
      out.taxLines = [{ label: c.tax.name, rate: rate * 100, amount: out.tax }];
    } else if (profile.country === 'US' || profile.country === 'CA') {
      const allowed = new Set(c.tax.optionalLines.map((x) => x.key));
      for (const t of profile.taxLines || []) {
        const rate = Number(t.rate);
        if (!allowed.has(t.key) || !(rate > 0) || rate >= 50) continue;
        const amount = round((taxableSum * rate) / 100);
        out.taxLines.push({ key: t.key, label: blank(t.label) ? c.tax.optionalLines.find((x) => x.key === t.key).label : String(t.label).trim(), rate, amount });
        out.tax += amount;
      }
      out.total = sum + out.tax;
    }
    return out;
  }

  // A deposit invoice: its total is the deposit asked for, its tax the matching share of the quote's.
  function depositTotals(doc, profile, rules) {
    const c = rules.countries[profile.country];
    const lines = (doc.lines || []).map((l) => ({ gross: lineCents(l), discount: 0, amount: lineCents(l), taxable: isTaxable(l) }));
    const sum = lines.reduce((a, l) => a + l.amount, 0);
    const taxableSum = lines.filter((l) => l.taxable).reduce((a, l) => a + l.amount, 0);
    const out = { lines, subtotal: sum, discount: 0, discountRate: null, lineDiscount: 0, taxableSum, net: sum, tax: 0, total: sum, taxLines: [], inclusive: false,
      allTaxable: lines.length > 0 && lines.every((l) => l.taxable), depositOf: doc.deposit.quoteTotal };
    if (usesGst(profile)) {
      // lines hold GST-inclusive amounts; GST is 1/11 (AU) or 3/23 (NZ) of the taxable part
      const rate = c.tax.rate;
      const tax = round((taxableSum * rate) / (1 + rate));
      Object.assign(out, { tax, net: sum - tax, inclusive: true });
      out.taxLines = [{ label: c.tax.name, rate: rate * 100, amount: tax }];
    } else if ((profile.country === 'US' || profile.country === 'CA') && Array.isArray(doc.deposit.taxLines)) {
      out.taxLines = doc.deposit.taxLines.map((x) => ({ key: x.key, label: x.label, rate: x.rate, amount: x.amount }));
      out.tax = out.taxLines.reduce((a, x) => a + x.amount, 0);
      out.total = sum + out.tax;
    }
    return out;
  }

  // A final invoice: the whole job, less the deposit invoice(s); total and tax are the balance's.
  function lessDeposits(job, deposits) {
    const paid = deposits.reduce((a, d) => a + (Number(d.amount) || 0), 0);
    const paidTax = deposits.reduce((a, d) => a + (Number(d.tax) || 0), 0);
    const byKey = (x) => x.key || x.label;
    const taxLines = job.taxLines.map((x) => {
      const less = deposits.reduce((a, d) => a + ((d.taxLines || []).filter((y) => byKey(y) === byKey(x)).reduce((b, y) => b + (Number(y.amount) || 0), 0)), 0);
      return Object.assign({}, x, { amount: x.amount - less });
    });
    const total = job.total - paid;
    const tax = job.tax - paidTax;
    return Object.assign({}, job, {
      job: { net: job.net, tax: job.tax, total: job.total, taxLines: job.taxLines },
      deposits: deposits.map((d) => ({ id: d.id, number: d.number, amount: Number(d.amount) || 0, tax: Number(d.tax) || 0, paidAt: d.paidAt || null })),
      paidBefore: paid, total, tax, net: total - tax, taxLines,
    });
  }

  /*
   * summary(tot, country) -> the totals block, the same in the editor, the preview and the PDF:
   * [{ key, vars, cents, strong, label }] where key is an i18n key (or label a ready string).
   */
  function summary(tot, rc) {
    const taxName = rc.tax.name, currency = rc.currency;
    const rows = [];
    const J = tot.job || tot;
    const rate = (r) => String(Math.round(Number(r) * 1000) / 1000);
    if (tot.discount > 0) {
      rows.push({ key: 'sum.subtotal', cents: tot.subtotal });
      rows.push(tot.discountRate ? { key: 'sum.discountPct', vars: { pct: rate(tot.discountRate) }, cents: -tot.discount } : { key: 'sum.discount', cents: -tot.discount });
    }
    const last = !tot.job;
    if (J.taxLines.length) {
      if (tot.inclusive) {
        rows.push({ key: 'pdf.totalInc', vars: { tax: taxName, currency }, cents: J.total, strong: last });
        rows.push({ key: 'pdf.taxIncluded', vars: { tax: taxName, rate: rate(J.taxLines[0].rate) }, cents: J.tax });
      } else {
        rows.push({ key: 'pdf.subtotalEx', vars: { tax: taxName }, cents: J.net });
        for (const x of J.taxLines) rows.push({ label: `${x.label} ${rate(x.rate)}%`, tax: x.label, rate: rate(x.rate), cents: x.amount });
        rows.push({ key: 'pdf.total', vars: { currency }, cents: J.total, strong: last });
      }
    } else {
      rows.push({ key: 'pdf.total', vars: { currency }, cents: J.total, strong: last });
    }
    if (tot.job) {
      for (const d of tot.deposits) rows.push({ key: d.paidAt ? 'sum.lessDepositPaid' : 'sum.lessDeposit', vars: { number: d.number }, paidAt: d.paidAt, cents: -d.amount });
      rows.push({ key: 'sum.balance', vars: { currency }, cents: tot.total, strong: true });
      if (tot.taxLines.length) rows.push({ key: 'sum.balanceTax', vars: { tax: taxName }, cents: tot.tax });
    }
    if (tot.deposit) rows.push({ key: 'sum.depositAsked', cents: tot.deposit });
    return rows;
  }

  /* ---------------- tax numbers ---------------- */
  // ABN: 11 digits; subtract 1 from the first digit, weight 10,1,3,...,19, the sum divides by 89.
  // https://abr.business.gov.au/Help/AbnFormat
  function abnValid(s) {
    const d = String(s || '').replace(/\s/g, '');
    if (!/^\d{11}$/.test(d)) return false;
    const w = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19];
    let sum = 0;
    for (let i = 0; i < 11; i++) sum += (Number(d[i]) - (i === 0 ? 1 : 0)) * w[i];
    return sum % 89 === 0;
  }
  // NZ IRD/GST number: 8 or 9 digits, mod-11 check digit (primary weights, then secondary).
  function irdValid(s) {
    const d = String(s || '').replace(/[\s-]/g, '');
    if (!/^\d{8,9}$/.test(d)) return false;
    const n = Number(d);
    if (n < 10000000 || n > 150000000) return false;
    const base = d.slice(0, -1).padStart(8, '0');
    const check = Number(d.slice(-1));
    const calc = (w) => {
      let sum = 0;
      for (let i = 0; i < 8; i++) sum += Number(base[i]) * w[i];
      const r = sum % 11;
      return r === 0 ? 0 : 11 - r;
    };
    let c = calc([3, 2, 7, 6, 5, 4, 3, 2]);
    if (c === 10) c = calc([7, 4, 3, 2, 5, 2, 7, 6]);
    return c !== 10 && c === check;
  }
  // Canada: 9-digit BN + RT + 4-digit account, e.g. 123456789 RT 0001.
  const bnValid = (s) => /^\d{9}\s?RT\s?\d{4}$/i.test(String(s || '').trim());

  /*
   * check -> { title, statement, perLineTax, issues: [{ code, level, field, rule }] }
   * level 'required': the document is not a valid tax invoice without it (the app asks before sending).
   * level 'recommended': shown as a hint.
   */
  function check(doc, profile, rules) {
    const c = rules.countries[profile.country];
    const t = totals(doc, profile, rules);
    // The rules' thresholds are about the value of the sale: for a deposit or final invoice that is
    // the whole job (the quote total), not only this invoice's part of it.
    const total = (t.job ? t.job.total : t.depositOf != null ? Math.max(t.total, t.depositOf) : t.total) / 100;
    const issues = [];
    const add = (code, level, field, rule) => issues.push({ code, level, field, rule: rule || null });
    const client = doc.client || {};
    const gst = usesGst(profile);
    let title, statement = null;

    if (blank(profile.name)) add('sellerName', 'required', 'profile.name');
    if (!(doc.lines || []).length) add('noLines', 'required', 'lines');
    (doc.lines || []).forEach((l, i) => { if (blank(l.desc)) add('lineDesc', 'required', `lines.${i}.desc`); });
    if (blank(doc.issueDate)) add('date', 'required', 'issueDate');

    if (doc.type === 'quote') {
      return { title: 'Quote', statement: null, perLineTax: false, issues, totals: t };
    }

    if (profile.country === 'AU') {
      title = gst ? c.tax.registeredTitle : c.tax.unregisteredTitle;
      if (gst) {
        if (blank(profile.taxId)) add('sellerTaxId', 'required', 'profile.taxId', 0);
        else if (!abnValid(profile.taxId)) add('sellerTaxIdCheck', 'recommended', 'profile.taxId', 6);
        // "$1,000 or more": the GST-inclusive price
        if (total >= c.tax.buyerIdentityFrom && blank(client.name) && blank(client.taxId)) add('buyerIdentity', 'required', 'client.name', 1);
        if (t.inclusive && t.allTaxable) statement = c.tax.inclusiveStatement;
      } else if (blank(profile.taxId)) add('sellerAbn', 'recommended', 'profile.taxId');
    } else if (profile.country === 'NZ') {
      title = gst ? c.tax.registeredTitle : c.tax.unregisteredTitle;
      if (gst) {
        // tiers are "more than $200" and "more than $1,000" of the GST-inclusive consideration
        if (total > 200 && blank(profile.taxId)) add('sellerTaxId', 'required', 'profile.taxId', 0);
        else if (!blank(profile.taxId) && !irdValid(profile.taxId)) add('sellerTaxIdCheck', 'recommended', 'profile.taxId');
        if (total > 1000) {
          const level = client.registered === true ? 'required' : 'recommended';
          const ids = ['address', 'phone', 'email', 'tradingName', 'taxId', 'website'];
          if (blank(client.name)) add('buyerName', level, 'client.name', 0);
          if (!ids.some((k) => !blank(client[k]))) add('buyerIdentifier', level, 'client.address', 0);
        }
        if (t.inclusive && t.allTaxable) statement = c.tax.inclusiveStatement;
      }
    } else {
      title = c.tax.registeredTitle; // "Invoice"
      if (profile.country === 'CA' && t.taxLines.some((x) => x.key === 'gsthst')) {
        // CRA input-tax-credit information: recommendations only (rules.json CA.itcTiers)
        if (total >= 30) {
          if (blank(profile.taxId)) add('sellerTaxId', 'recommended', 'profile.taxId', 0);
          else if (!bnValid(profile.taxId)) add('sellerTaxIdCheck', 'recommended', 'profile.taxId', 0);
        }
        if (total >= 150) {
          if (blank(client.name)) add('buyerName', 'recommended', 'client.name', 0);
          if (!(Number(profile.termsDays) >= 0) || profile.termsDays === '' || profile.termsDays == null) add('paymentTerms', 'recommended', 'profile.termsDays', 0);
        }
      }
    }
    const perLineTax = (gst || t.taxLines.length > 0) && !t.allTaxable && (doc.lines || []).length > 0;
    return { title, statement, perLineTax, issues, totals: t };
  }

  const ready = (result) => !result.issues.some((i) => i.level === 'required');

  /* ---------------- numbering and dates ---------------- */
  const PREFIX = { quote: 'Q-', invoice: 'INV-' };
  // counters only ever go up, so a number is never reused, even after a delete. counters.style[type]
  // ({ prefix, width }) is there once someone has typed a number of their own, like "2026-105".
  const styleOf = (counters, type) => (counters.style && counters.style[type]) || { prefix: PREFIX[type], width: 4 };
  const written = (counters, type, n) => { const s = styleOf(counters, type); return s.prefix + String(n).padStart(s.width, '0'); };
  const peekNumber = (counters, type) => written(counters, type, (Number(counters[type]) || 0) + 1);
  function nextNumber(counters, type) {
    counters[type] = (Number(counters[type]) || 0) + 1;
    return written(counters, type, counters[type]);
  }
  // "2026-105" -> { prefix: '2026-', n: 105, width: 3 }; null when it doesn't end in a number
  function splitNumber(s) {
    const m = /^(.*?)(\d{1,9})$/.exec(String(s == null ? '' : s).trim());
    return m ? { prefix: m[1], n: Number(m[2]), width: m[2].length } : null;
  }
  // The next one is to be `text`. False when it doesn't end in a number.
  function setNext(counters, type, text) {
    const x = splitNumber(text);
    if (!x) return false;
    counters.style = Object.assign({}, counters.style, { [type]: { prefix: x.prefix, width: x.width } });
    counters[type] = x.n - 1;
    return true;
  }
  /*
   * Change one document's number. 'empty', 'taken' (another of the same type has it) or 'ok'. When it ends
   * in a number, later ones carry on from the highest with that beginning. Links to it follow.
   */
  function renumber(doc, text, docs, counters) {
    const v = String(text == null ? '' : text).trim().slice(0, 24);
    if (!v) return 'empty';
    if (v === doc.number) return 'ok';
    if (docs.some((x) => x !== doc && x.type === doc.type && String(x.number).toLowerCase() === v.toLowerCase())) return 'taken';
    const old = doc.number;
    doc.number = v;
    for (const x of docs) {
      if (doc.type === 'quote' && x.fromQuote === old && (x.quoteId === doc.id || doc.invoiceId === x.id || doc.depositInvoiceId === x.id)) x.fromQuote = v;
      if (doc.type === 'invoice') for (const r of x.deposits || []) if (r.id === doc.id) r.number = v;
    }
    const x = splitNumber(v);
    if (x) {
      const top = docs.filter((y) => y.type === doc.type).map((y) => splitNumber(y.number)).filter((y) => y && y.prefix === x.prefix).reduce((a, y) => Math.max(a, y.n), x.n);
      const same = styleOf(counters, doc.type).prefix === x.prefix;
      counters.style = Object.assign({}, counters.style, { [doc.type]: { prefix: x.prefix, width: x.width } });
      counters[doc.type] = same ? Math.max(Number(counters[doc.type]) || 0, top) : top;
    }
    return 'ok';
  }

  function addDays(iso, days) {
    const [y, m, d] = String(iso).split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + (Number(days) || 0)));
    return dt.toISOString().slice(0, 10);
  }
  function today(now) {
    const d = now ? new Date(now) : new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function newDoc(type, profile, counters, now, id) {
    const issueDate = today(now);
    const doc = {
      id: id || 'd' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36),
      type,
      number: nextNumber(counters, type),
      issueDate,
      client: {},
      lines: [],
      notes: '',
      status: 'draft',
    };
    if (type === 'invoice') doc.dueDate = addDays(issueDate, profile.termsDays == null ? 14 : profile.termsDays);
    else doc.validUntil = addDays(issueDate, 30);
    return doc;
  }

  // One tap: a quote becomes an invoice with the same client and lines and its own number.
  function quoteToInvoice(quote, profile, counters, now, id) {
    const inv = newDoc('invoice', profile, counters, now, id);
    inv.client = JSON.parse(JSON.stringify(quote.client || {}));
    inv.lines = JSON.parse(JSON.stringify(quote.lines || []));
    const disc = normalisePart(quote.discount);
    if (disc) inv.discount = disc;
    inv.notes = quote.notes || '';
    if (quote.lang) inv.lang = quote.lang;
    if (quote.photos && quote.photos.length) inv.photos = quote.photos.slice();
    inv.fromQuote = quote.number;
    quote.invoiceId = inv.id;
    quote.status = 'accepted';
    return inv;
  }

  /*
   * depositInvoice(quote, ...) -> the deposit invoice for the deposit the quote asks for.
   * Its lines hold the deposit with the tax split in the quote's proportions:
   *   AU/NZ registered: GST-inclusive amounts, a taxable part and (if the quote has GST-free lines)
   *     a GST-free part, so GST is 1/11 (AU) or 3/23 (NZ) of the taxable part.
   *   US/CA: the amount before tax, and each tax line's share of the quote's tax (kept on the invoice
   *     so the total is exactly the deposit).
   * desc: the line text (from the UI, translated).
   */
  function depositInvoice(quote, profile, rules, counters, now, id, desc) {
    const job = jobTotals(quote, profile, rules);
    const amount = partCents(job.total, quote.deposit);
    if (!(amount > 0)) return null;
    const inv = newDoc('invoice', profile, counters, now, id);
    inv.kind = 'deposit';
    if (quote.lang) inv.lang = quote.lang;
    inv.client = JSON.parse(JSON.stringify(quote.client || {}));
    if (quote.clientId) inv.clientId = quote.clientId;
    inv.fromQuote = quote.number;
    inv.quoteId = quote.id;
    const dep = { type: normalisePart(quote.deposit).type, value: normalisePart(quote.deposit).value, amount, quoteTotal: job.total };
    const line = (c, taxable) => ({ qty: 1, desc: desc || '', unit: '', price: c / 100, taxable });
    if (usesGst(profile)) {
      // the taxable part of the job, including its GST
      const taxableInc = profile.pricesIncludeTax ? job.taxableSum : job.taxableSum + job.tax;
      const taxablePart = job.total > 0 ? Math.min(amount, round((amount * taxableInc) / job.total)) : 0;
      dep.taxable = taxablePart;
      inv.lines = [];
      if (taxablePart > 0) inv.lines.push(line(taxablePart, true));
      if (amount - taxablePart > 0) inv.lines.push(line(amount - taxablePart, false));
    } else if (job.taxLines.length) {
      dep.taxLines = job.taxLines.map((x) => ({ key: x.key, label: x.label, rate: x.rate, amount: job.total > 0 ? round((x.amount * amount) / job.total) : 0 }));
      const tax = dep.taxLines.reduce((a, x) => a + x.amount, 0);
      inv.lines = [line(amount - tax, true)];
    } else {
      inv.lines = [line(amount, true)];
    }
    inv.deposit = dep;
    inv.notes = '';
    quote.depositInvoiceId = inv.id;
    quote.status = 'accepted';
    return inv;
  }

  /*
   * finalInvoice(quote, depositDocs, ...) -> the invoice for the whole job (same lines and discount
   * as the quote), less the deposit invoice(s). Each deposit's amount and tax are copied from the
   * deposit invoice as it was made (or sent), so the two invoices always add up to the job.
   */
  function finalInvoice(quote, depositDocs, profile, rules, counters, now, id) {
    const inv = quoteToInvoice(quote, profile, counters, now, id);
    inv.kind = 'final';
    inv.quoteId = quote.id;
    if (quote.clientId) inv.clientId = quote.clientId;
    inv.deposits = (depositDocs || []).filter(Boolean).map((d) => depositRef(d, d.profileSnapshot || profile, rules));
    return inv;
  }
  function depositRef(d, profile, rules) {
    const t = totals(d, profile, rules);
    return { id: d.id, number: d.number, amount: t.total, tax: t.tax, taxLines: t.taxLines.map((x) => ({ key: x.key, label: x.label, amount: x.amount })), paidAt: d.paidAt || null };
  }

  return { totals, summary, check, ready, abnValid, irdValid, bnValid, nextNumber, peekNumber, splitNumber, setNext, renumber, addDays, today, newDoc, quoteToInvoice, depositInvoice, finalInvoice, depositRef, normalisePart, partCents, cents, usesGst };
});
