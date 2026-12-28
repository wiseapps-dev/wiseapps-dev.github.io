/*
 * passes.js: when the International Space Station and the Tiangong station can be seen from a place.
 * Pure (no DOM, no network); app.js fetches the orbits and test/passes.test.js checks the results
 * against an independent calculation (Python sgp4 + skyfield).
 *
 * A pass is "visible" while three things are true at once: the station is at least 10 degrees up, it is
 * still in sunlight, and the sky here is dark enough (the Sun more than 6 degrees below the horizon).
 * Orbits drift: they are used for up to MAX_AGE_DAYS after they were measured, then a fresh copy is needed.
 */
(function (root, factory) {
  const sat = root.satellite || (typeof require === 'function' ? require('./vendor/satellite.js') : null);
  const api = factory(sat);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Passes = api;
})(typeof window !== 'undefined' ? window : globalThis, function (sat) {
  'use strict';
  const D = Math.PI / 180;
  const RE = 6378.137, RSUN = 696000, AU = 149597870.7;
  const MIN_ALT = 10, SUN_ALT = -6;
  const DAYS = 10;            // how far ahead passes are worth giving
  const MAX_AGE_DAYS = 14;    // older orbits than this are not used
  const REFRESH_HOURS = 20;   // ask for a fresh copy when the one on the phone is older than this
  // Brightness at 1,000 km when half lit; the usual published values.
  const STD_MAG = { iss: -1.8, tiangong: -0.6 };

  const jday = (ms) => ms / 864e5 + 2440587.5;
  // The Sun's direction (km, equatorial of date): Astronomical Almanac low-precision formula, good to 0.01 degrees.
  function sunVec(ms) {
    const n = jday(ms) - 2451545.0;
    const L = (280.46 + 0.9856474 * n) * D, g = (357.528 + 0.9856003 * n) * D;
    const l = L + (1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * D, e = (23.439 - 4e-7 * n) * D;
    const r = (1.00014 - 0.01671 * Math.cos(g) - 0.00014 * Math.cos(2 * g)) * AU;
    return [r * Math.cos(l), r * Math.cos(e) * Math.sin(l), r * Math.sin(e) * Math.sin(l)];
  }
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const len = (a) => Math.hypot(a[0], a[1], a[2]);
  // Outside the Earth's full shadow (the narrowing cone behind it)?
  function sunlit(r, sun) {
    const R = len(sun), u = [sun[0] / R, sun[1] / R, sun[2] / R];
    const along = dot(r, u);
    if (along > 0) return true;
    const off = Math.sqrt(Math.max(0, dot(r, r) - along * along));
    return off > RE - (-along) * (RSUN - RE) / R;
  }

  function parse(feed) {
    if (!feed || !Array.isArray(feed.sats)) return [];
    return feed.sats.map((s) => {
      try {
        const rec = sat.twoline2satrec(s.l1, s.l2);
        if (rec.error || !(rec.no > 0)) return null;
        return { id: s.id, rec, epoch: (rec.jdsatepoch - 2440587.5) * 864e5 };
      } catch (e) { return null; }
    }).filter(Boolean);
  }
  const usable = (sats, now) => sats.filter((s) => Math.abs(now - s.epoch) < MAX_AGE_DAYS * 864e5);
  const stale = (feed, now) => !feed || !(now - Date.parse(feed.at) < REFRESH_HOURS * 3600e3);

  function site(loc) {
    const o = { latitude: loc.lat * D, longitude: loc.lon * D, height: 0 };
    const la = o.latitude, lo = o.longitude;
    return { o, up: [Math.cos(la) * Math.cos(lo), Math.cos(la) * Math.sin(lo), Math.sin(la)] };
  }
  const sunAlt = (st, ms, gmst) => {
    const s = sunVec(ms), R = len(s), c = Math.cos(gmst), n = Math.sin(gmst);
    return Math.asin((st.up[0] * (c * s[0] + n * s[1]) + st.up[1] * (c * s[1] - n * s[0]) + st.up[2] * s[2]) / R) / D;
  };
  function look(s, st, ms) {
    const d = new Date(ms), pv = sat.propagate(s.rec, d);
    if (!pv || !pv.position) return null;
    const gmst = sat.gstime(d);
    const a = sat.ecfToLookAngles(st.o, sat.eciToEcf(pv.position, gmst));
    return { alt: a.elevation / D, az: ((a.azimuth / D) % 360 + 360) % 360, km: a.rangeSat, r: [pv.position.x, pv.position.y, pv.position.z], gmst };
  }
  function magnitude(id, p, ms) {
    // the angle Sun - station - you, from the station's position and the direction to you
    const sun = sunVec(ms), toSun = [sun[0] - p.r[0], sun[1] - p.r[1], sun[2] - p.r[2]];
    const ob = p.obs, toMe = [ob[0] - p.r[0], ob[1] - p.r[1], ob[2] - p.r[2]];
    const ph = Math.acos(Math.max(-1, Math.min(1, dot(toSun, toMe) / len(toSun) / len(toMe))));
    const f = Math.sin(ph) + (Math.PI - ph) * Math.cos(ph);
    return (STD_MAG[id] == null ? 0 : STD_MAG[id]) + 5 * Math.log10(p.km / 1000) - 2.5 * Math.log10(Math.max(f, 1e-3));
  }

  // One place, one station: every visible pass from `from` for `days` days.
  function passes(s, loc, from, days) {
    const st = site(loc), out = [], end = +from + (days || DAYS) * 864e5;
    const at = (ms) => {
      const p = look(s, st, ms);
      if (!p) return null;
      p.lit = sunlit(p.r, sunVec(ms));
      return p;
    };
    const seen = (p) => p && p.alt >= MIN_ALT && p.lit;
    let ms = +from;
    while (ms < end) {
      const g = sat.gstime(new Date(ms));
      const sa = sunAlt(st, ms, g);
      if (sa > SUN_ALT + 4) { ms += Math.min(3600e3, (sa - SUN_ALT) / 15 * 0.8 * 3600e3); continue; } // daylight: jump on
      const p = look(s, st, ms);
      if (!p) { ms += 60e3; continue; }
      if (p.alt < -25) { ms += 180e3; continue; }
      if (p.alt < MIN_ALT - 12) { ms += 45e3; continue; }
      // A pass is close: go through it in 10-second steps until the station has set again.
      let a = ms - 60e3, vis = null, best = null, prev = null, last = null, t = a, was = false;
      for (; t < a + 25 * 60e3; t += 10e3) {
        const q = at(t);
        if (!q) break;
        const dark = sunAlt(st, t, q.gmst) <= SUN_ALT;
        const ok = dark && seen(q) && t >= +from;
        if (ok) {
          if (!vis) vis = edge(at, prev == null ? t : prev, t, st);
          if (!best || q.alt > best.alt) best = Object.assign({ t }, q);
          last = t;
        } else if (vis) break;
        if (q.alt > MIN_ALT) was = true;
        if (was && q.alt < 0) break;
        prev = t;
      }
      if (vis && best && last - vis > 20e3) {
        const e = edge(at, t, last, st);
        // the highest point, to a second: overhead the station moves a degree every second
        let lo = Math.max(vis, best.t - 10e3), hi = Math.min(e, best.t + 10e3);
        while (hi - lo > 1000) { const x = lo + (hi - lo) / 3, y = hi - (hi - lo) / 3; if (at(x).alt < at(y).alt) lo = x; else hi = y; }
        const top = Math.round((lo + hi) / 2000) * 1000, tq = at(top);
        if (tq && tq.alt > best.alt) best = Object.assign({ t: top }, tq);
        const pt = (x) => { const q = at(x); return { t: new Date(x), az: q.az, alt: q.alt }; };
        const o = st.o, N = RE; // a round Earth is close enough for a brightness
        const gm = best.gmst + o.longitude;
        best.obs = [N * Math.cos(o.latitude) * Math.cos(gm), N * Math.cos(o.latitude) * Math.sin(gm), N * Math.sin(o.latitude)];
        const fin = pt(e);
        out.push({ sat: s.id, start: pt(vis), max: { t: new Date(best.t), az: best.az, alt: best.alt }, end: fin, fades: fin.alt > MIN_ALT + 1.5, mag: Math.round(magnitude(s.id, best, best.t) * 10) / 10 });
      }
      ms = Math.max(t, ms) + 60e3;
      const z = look(s, st, ms);
      if (z && z.alt > 0) ms += 4 * 60e3;
    }
    return out;
  }
  // The moment (to a second) between `off` (not visible) and `on` (visible).
  function edge(at, off, on, st) {
    const ok = (t) => { const q = at(t); return q && q.alt >= MIN_ALT && q.lit && sunAlt(st, t, q.gmst) <= SUN_ALT; };
    if (ok(off)) return off;
    while (Math.abs(on - off) > 800) { const m = (on + off) / 2; if (ok(m)) on = m; else off = m; }
    return Math.round(on / 1000) * 1000;
  }

  function compute(feed, loc, from, days) {
    const list = [];
    usable(parse(feed), +from).forEach((s) => list.push(...passes(s, loc, from, days)));
    return list.sort((a, b) => a.start.t - b.start.t);
  }
  // Where the station is, every `step` seconds of a pass, for drawing its path.
  function track(feed, pass, loc, step) {
    const s = parse(feed).find((x) => x.id === pass.sat);
    if (!s) return [];
    const st = site(loc), out = [];
    for (let t = +pass.start.t; t <= +pass.end.t; t += (step || 10) * 1000) { const p = look(s, st, t); if (p) out.push({ t, az: p.az, alt: p.alt }); }
    return out;
  }
  function where(feed, id, loc, ms) {
    const s = parse(feed).find((x) => x.id === id);
    const p = s && look(s, site(loc), ms);
    return p && { az: p.az, alt: p.alt, km: p.km, lit: sunlit(p.r, sunVec(ms)) };
  }
  // -> 'brilliant' (brighter than any star or planet but Venus), 'bright' or 'faint'
  const brightness = (m) => (m <= -2.5 ? 'brilliant' : m <= 0.5 ? 'bright' : 'faint');

  return { DAYS, MAX_AGE_DAYS, REFRESH_HOURS, MIN_ALT, parse, usable, stale, compute, passes, track, where, brightness, sunVec, sunlit };
});
