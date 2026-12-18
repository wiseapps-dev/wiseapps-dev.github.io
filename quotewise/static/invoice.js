/*
 * invoice.js: totals, the country checks, numbering and dates. No DOM, no network.
 *
 * Money is worked in whole cents. A line is { qty, desc, unit, price, taxable } where price is
 * the unit price as entered (GST-inclusive when profile.pricesIncludeTax, AU/NZ only).
 *
 * profile: { country: 'AU'|'NZ'|'US'|'CA', name, taxId, registered, address, email, phone,
 *            payment, termsDays, pricesIncludeTax, taxLines: [{ key, label, rate }] (US/CA, rate in %) }
 * doc:     { type: 'quote'|'invoice', number, issueDate 'YYYY-MM-DD', dueDate, client: { name,
 *            address, email, phone, taxId, tradingName, website, registered }, lines, notes }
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
  const lineCents = (l) => Math.round((Number(l.qty) || 0) * cents(l.price));
  const isTaxable = (l) => l.taxable !== false;
  const blank = (s) => !String(s == null ? '' : s).trim();

  function usesGst(profile) {
    return (profile.country === 'AU' || profile.country === 'NZ') && !!profile.registered;
  }

  /*
   * totals -> { lines: [{ amount }], net, tax, total, taxLines: [{ label, rate, amount }], inclusive, allTaxable }
   * all in cents. AU/NZ: one GST line at the rules rate (none when not registered).
   * US/CA: the user's optional lines (sales tax; GST/HST and PST/QST), on taxable lines, prices ex tax.
   */
  function totals(doc, profile, rules) {
    const c = rules.countries[profile.country];
    const lines = (doc.lines || []).map((l) => ({ amount: lineCents(l), taxable: isTaxable(l) }));
    const sum = lines.reduce((a, l) => a + l.amount, 0);
    const taxableSum = lines.filter((l) => l.taxable).reduce((a, l) => a + l.amount, 0);
    const allTaxable = lines.length > 0 && lines.every((l) => l.taxable);
    const out = { lines, net: sum, tax: 0, total: sum, taxLines: [], inclusive: false, allTaxable };
    if (usesGst(profile)) {
      const rate = c.tax.rate;
      if (profile.pricesIncludeTax) {
        const tax = Math.round((taxableSum * rate) / (1 + rate));
        Object.assign(out, { tax, net: sum - tax, total: sum, inclusive: true });
      } else {
        const tax = Math.round(taxableSum * rate);
        Object.assign(out, { tax, net: sum, total: sum + tax });
      }
      out.taxLines = [{ label: c.tax.name, rate: rate * 100, amount: out.tax }];
    } else if (profile.country === 'US' || profile.country === 'CA') {
      const allowed = new Set(c.tax.optionalLines.map((x) => x.key));
      for (const t of profile.taxLines || []) {
        const rate = Number(t.rate);
        if (!allowed.has(t.key) || !(rate > 0) || rate >= 50) continue;
        const amount = Math.round((taxableSum * rate) / 100);
        out.taxLines.push({ key: t.key, label: blank(t.label) ? c.tax.optionalLines.find((x) => x.key === t.key).label : String(t.label).trim(), rate, amount });
        out.tax += amount;
      }
      out.total = sum + out.tax;
    }
    return out;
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
    const total = t.total / 100;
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
  // counters only ever go up, so a number is never reused, even after a delete
  function nextNumber(counters, type) {
    const n = (Number(counters[type]) || 0) + 1;
    counters[type] = n;
    return PREFIX[type] + String(n).padStart(4, '0');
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
    inv.notes = quote.notes || '';
    inv.fromQuote = quote.number;
    quote.invoiceId = inv.id;
    quote.status = 'accepted';
    return inv;
  }

  return { totals, check, ready, abnValid, irdValid, bnValid, nextNumber, addDays, today, newDoc, quoteToInvoice, cents, usesGst };
});
