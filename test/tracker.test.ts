import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("../public/t.js", import.meta.url), "utf8");

/**
 * Load the real tracker in a fake page and return what it would POST.
 * `jar` is the browser's cookies in send order. Writing a cookie updates our
 * own-domain copy; names listed in `hostOnly` keep a separate copy that is read
 * first, as happens when the storefront sets `_fbc` without a Domain.
 */
function visit(jar: Map<string, string>, search: string, opts: { now?: number; hostOnly?: Record<string, string> } = {}) {
  const posts: any[] = [];
  const document = {
    referrer: "",
    currentScript: null,
    querySelector: () => null,
    get cookie() {
      return [...Object.entries(opts.hostOnly ?? {}), ...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    },
    set cookie(s: string) {
      const pair = s.split(";")[0];
      jar.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
    },
  };
  const location = {
    href: "https://www.lucirajewelry.com/" + search,
    search, protocol: "https:", host: "www.lucirajewelry.com", hostname: "www.lucirajewelry.com",
  };
  class FakeDate extends Date { static now() { return opts.now ?? 2_000; } }
  const window: any = { location };
  vm.runInNewContext(source, {
    window, document, URL, Date: FakeDate, navigator: {},
    fetch: (_u: string, o: any) => { posts.push(JSON.parse(o.body)); return Promise.resolve(); },
  });
  window.lucira("identify", { phone: "9999999999" });
  return posts.at(-1);
}

const fbc = (at: number, id: string) => encodeURIComponent(`fb.1.${at}.${id}`);

test("tracker: plain Meta click saves the campaign and the click", () => {
  const p = visit(new Map(), "?fbclid=A&utm_campaign=rings");
  assert.equal(p.cookies.fbclid, "A");
  assert.equal(p.landing.meta.utm_campaign, "rings");
});

test("tracker: campaign is saved even when the pixel set _fbc first", () => {
  const p = visit(new Map([["_fbc", fbc(1000, "A")]]), "?fbclid=A&utm_campaign=rings");
  assert.equal(p.landing.meta?.utm_campaign, "rings");
  // Same click: keep the pixel's own value.
  assert.equal(p.cookies._fbc, "fb.1.1000.A");
});

test("tracker: a returning visitor's new click replaces the old campaign", () => {
  const jar = new Map<string, string>();
  visit(jar, "?fbclid=A&utm_campaign=old");
  jar.set("_fbc", fbc(5000, "B"));
  const p = visit(jar, "?fbclid=B&utm_campaign=new", { now: 5001 });
  assert.equal(p.cookies.fbclid, "B");
  assert.equal(p.landing.meta?.utm_campaign, "new");
});

test("tracker: a stale storefront _fbc does not hide the new click", () => {
  const p = visit(new Map(), "?fbclid=B&utm_campaign=new", { now: 5000, hostOnly: { _fbc: fbc(1000, "A") } });
  assert.equal(p.cookies.fbclid, "B");
  assert.equal(p.cookies._fbc, "fb.1.5000.B");
  assert.equal(p.landing.meta?.utm_campaign, "new");
});

test("tracker: a click we did not see never gets the previous click's campaign", () => {
  const jar = new Map<string, string>();
  visit(jar, "?fbclid=A&utm_campaign=old");
  jar.set("_fbc", fbc(9000, "B")); // pixel caught B on a page without our tracker
  const p = visit(jar, "", { now: 9500 });
  assert.equal(p.cookies.fbclid, "B");
  assert.equal(p.landing.meta, undefined);
});

test("tracker: later pages and reloads keep the click and its campaign", () => {
  const jar = new Map<string, string>();
  visit(jar, "?fbclid=A&utm_campaign=rings");
  for (const search of ["", "?fbclid=A&utm_campaign=rings"]) {
    const p = visit(jar, search, { now: 8000 });
    assert.equal(p.cookies._fbc, "fb.1.2000.A");
    assert.equal(p.landing.meta.utm_campaign, "rings");
  }
});

test("tracker: cookies saved by the previous tracker version still work", () => {
  const lp = encodeURIComponent(JSON.stringify({ u: "https://x/?fbclid=A", utm_campaign: "rings" }));
  const p = visit(new Map([["_fbc", fbc(1000, "A")], ["_lucira_m_lp", lp]]), "");
  assert.equal(p.landing.meta?.utm_campaign, "rings");
});

test("tracker: Google clicks are unaffected", () => {
  const p = visit(new Map(), "?gclid=G&utm_campaign=brand");
  assert.equal(p.cookies.gclid, "G");
  assert.equal(p.landing.google.utm_campaign, "brand");
  assert.equal(p.landing.meta, undefined);
});
