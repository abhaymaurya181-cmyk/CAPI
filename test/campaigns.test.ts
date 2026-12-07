import { test } from "node:test";
import assert from "node:assert/strict";
import { Timestamp } from "@google-cloud/firestore";
import { campaignOf, summarizeCampaigns } from "../src/lib/campaigns.js";
import type { ConversionLog, LandingInfo, Visitor } from "../src/lib/firestore.js";

const at = (iso: string) => Timestamp.fromDate(new Date(iso));
const click = (iso: string, landing?: LandingInfo) => ({ captured_at: at(iso), landing });
type V = Pick<Visitor, "click_ids">;

const DAY = 24 * 3600 * 1000;
const opts = { model: "last", group: "campaign", windowMs: 90 * DAY } as const;
const sale = (iso: string) => ({ ms: new Date(iso).getTime(), windowMs: 90 * DAY });

function log(over: Partial<ConversionLog>): ConversionLog {
  return {
    source: "ornaverse_offline",
    order_id: "1",
    order_amount: 1000,
    currency: "INR",
    event_time: at("2026-11-20T06:00:00Z"),
    action_source: "physical_store",
    created_at: at("2026-11-20T06:00:00Z"),
    updated_at: at("2026-11-20T06:00:00Z"),
    ...over,
  } as ConversionLog;
}

const both: V = {
  click_ids: {
    google: {
      first: click("2026-11-01T00:00:00Z", { utm_campaign: "shopping", utm_source: "google", utm_medium: "cpc" }),
      last: click("2026-11-05T00:00:00Z", { utm_campaign: "brand" }),
    },
    meta: { first: click("2026-11-10T00:00:00Z", { utm_campaign: "Rings+Copy" }) },
  },
};

test("campaignOf: first and last click pick one campaign across platforms", () => {
  assert.deepEqual(campaignOf([both], "first", "campaign"), {
    key: "google:shopping", platform: "google", name: "shopping",
  });
  // "+" in a UTM value is a space.
  assert.deepEqual(campaignOf([both], "last", "campaign"), {
    key: "meta:rings copy", platform: "meta", name: "Rings Copy",
  });
});

test("campaignOf: groups by source / medium, and null when the UTM is missing", () => {
  assert.equal(campaignOf([both], "first", "source").name, "google / cpc");
  assert.deepEqual(campaignOf([both], "first", "term"), { key: "google:", platform: "google", name: null });
});

test("campaignOf: a sale ignores clicks after it and outside the window", () => {
  // Meta click (10 Nov) is after the sale, so the last Google click wins.
  assert.equal(campaignOf([both], "last", "campaign", sale("2026-11-07T00:00:00Z")).name, "brand");
  // Only the first Google click is before this sale.
  assert.equal(campaignOf([both], "last", "campaign", sale("2026-11-02T00:00:00Z")).name, "shopping");
  assert.equal(campaignOf([both], "last", "campaign", sale("2026-10-01T00:00:00Z")).platform, "none");
  assert.equal(campaignOf([both], "last", "campaign", sale("2027-06-01T00:00:00Z")).platform, "none");
});

test("campaignOf: uses every visitor doc of the same person", () => {
  const other: V = { click_ids: { google: { last: click("2026-11-15T00:00:00Z", { utm_campaign: "pune" }) } } };
  assert.equal(campaignOf([both, other], "last", "campaign").name, "pune");
});

test("summarizeCampaigns: each order lands in one row and totals add up", () => {
  const s = summarizeCampaigns(
    [both, {}],
    [
      { log: log({ order_id: "a", order_amount: 5000 }), visitors: [both] },
      { log: log({ order_id: "b", order_amount: 2000, action_source: "website" }), visitors: [both] },
      { log: log({ order_id: "c", order_amount: 9000 }), visitors: [] },
      { log: log({ order_id: "v", order_amount: 0, event_type: "store_visit" }), visitors: [both] },
    ],
    opts
  );
  const rings = s.rows.find((r) => r.key === "meta:rings copy")!;
  assert.deepEqual(
    [rings.visitors, rings.store_visits, rings.orders, rings.store_orders, rings.online_orders, rings.value],
    [1, 1, 2, 1, 1, 7000]
  );
  const none = s.rows.find((r) => r.platform === "none")!;
  assert.deepEqual([none.visitors, none.orders, none.value], [1, 1, 9000]);
  assert.equal(s.rows.reduce((n, r) => n + r.orders, 0), 3);
  assert.equal(s.orders.length, 3);
});

test("summarizeCampaigns: channel filter applies to orders; names differing only in case merge", () => {
  const v = (name: string): V => ({
    click_ids: { google: { last: click("2026-11-15T00:00:00Z", { utm_campaign: name }) } },
  });
  const s = summarizeCampaigns(
    [],
    [
      { log: log({ order_id: "a" }), visitors: [v("Brand")] },
      { log: log({ order_id: "b" }), visitors: [v("brand")] },
      { log: log({ order_id: "c", action_source: "website" }), visitors: [v("brand")] },
    ],
    { ...opts, channel: "offline" }
  );
  assert.equal(s.rows.length, 1);
  assert.equal(s.rows[0].orders, 2);
  assert.equal(s.rows[0].online_orders, 0);
});
