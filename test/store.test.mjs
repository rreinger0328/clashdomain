import test from "node:test";
import assert from "node:assert/strict";
import {
  dateInTimeZone,
  daysBetween,
  mergeHistory,
  normalizeRootFile,
  parseProviderRoots,
  renderProvider,
  selectProviderDomains,
} from "../crawler/lib/store.mjs";

const day = (s) => new Date(`${s}T04:00:00Z`); // 12:00 Asia/Shanghai

test("date helpers use the configured time zone", () => {
  assert.equal(dateInTimeZone(new Date("2027-01-01T16:30:00Z"), "Asia/Shanghai"), "2027-01-02");
  assert.equal(dateInTimeZone(new Date("2027-01-01T15:30:00Z"), "Asia/Shanghai"), "2027-01-01");
  assert.equal(daysBetween("2027-01-01", "2027-01-15"), 14);
});

test("allowlist is always kept; observed domains merge and are sorted", () => {
  const observations = new Map([
    ["zhixunkeji.xyz", { hosts: new Set(["ts3.zhixunkeji.xyz", "ts.zhixunkeji.xyz"]), evidence: new Set(["ts", "key"]) }],
    ["doudou520.online", { hosts: ["tx-vv.doudou520.online"], evidence: ["manifest:segment"] }],
    ["hiqmu9.top", { hosts: ["pic.hiqmu9.top"], evidence: ["gif"] }],
  ]);
  const res = mergeHistory(null, {
    observations,
    allowlist: ["weilaiyunfu.xyz", "zhixunkeji.xyz", "wobiuy.cn", "doudou520.online"],
    denylist: ["hiqmu9.top"],
    now: day("2027-01-02"),
    retentionDays: 14,
    staleDays: 30,
  });
  assert.deepEqual(res.providerDomains, ["doudou520.online", "weilaiyunfu.xyz", "wobiuy.cn", "zhixunkeji.xyz"]);
  assert.equal(res.history.domains["hiqmu9.top"], undefined);
  assert.equal(res.history.domains["zhixunkeji.xyz"].allowlisted, true);
  assert.equal(res.history.domains["zhixunkeji.xyz"].hit_runs, 1);
  assert.deepEqual(res.history.domains["zhixunkeji.xyz"].hosts, ["ts.zhixunkeji.xyz", "ts3.zhixunkeji.xyz"]);
  assert.deepEqual(res.history.domains["zhixunkeji.xyz"].evidence, ["key", "ts"]);
});

test("auto domains expire from provider by retention and from history by stale days", () => {
  const existing = {
    version: 1,
    updated_at: "2027-01-02T04:00:00.000Z",
    domains: {
      "weilaiyunfu.xyz": {
        first_seen: "2026-12-01",
        last_seen: "2026-12-01",
        last_run: "2026-12-01T04:00:00.000Z",
        hit_runs: 5,
        evidence: ["m3u8"],
        hosts: ["hls.weilaiyunfu.xyz"],
        allowlisted: true,
        source: "allowlist",
      },
      "recent.example": {
        first_seen: "2026-12-20",
        last_seen: "2026-12-20",
        last_run: "2026-12-20T04:00:00.000Z",
        hit_runs: 1,
        evidence: ["m3u8"],
        hosts: ["hls.recent.example"],
        allowlisted: false,
        source: "auto",
      },
      "stale.example": {
        first_seen: "2026-11-01",
        last_seen: "2026-11-01",
        last_run: "2026-11-01T04:00:00.000Z",
        hit_runs: 1,
        evidence: ["ts"],
        hosts: ["ts.stale.example"],
        allowlisted: false,
        source: "auto",
      },
    },
  };
  const observations = new Map([
    ["fresh.example", { hosts: new Set(["hls.fresh.example"]), evidence: new Set(["m3u8", "manifest:segment"]) }],
  ]);
  const res = mergeHistory(existing, {
    observations,
    allowlist: ["weilaiyunfu.xyz"],
    denylist: [],
    now: day("2027-01-02"),
    retentionDays: 14,
    staleDays: 30,
  });
  // 2026-12-20 is 13 days before 2027-01-02 -> still inside 14-day retention window.
  assert.ok(res.providerDomains.includes("weilaiyunfu.xyz"));
  assert.ok(res.providerDomains.includes("recent.example"));
  assert.ok(res.providerDomains.includes("fresh.example"));
  assert.equal(res.providerDomains.includes("stale.example"), false);
  assert.equal(res.history.domains["stale.example"], undefined);
});

test("retention hides but does not delete a 20-day-old auto domain (staleDays=30)", () => {
  const existing = {
    version: 1,
    updated_at: "2026-12-14T04:00:00.000Z",
    domains: {
      "old.example": {
        first_seen: "2026-12-13",
        last_seen: "2026-12-13",
        last_run: "2026-12-13T04:00:00.000Z",
        hit_runs: 2,
        evidence: ["ts"],
        hosts: ["ts.old.example"],
        allowlisted: false,
        source: "auto",
      },
    },
  };
  const res = mergeHistory(existing, {
    observations: new Map([["fresh.example", { hosts: ["hls.fresh.example"], evidence: ["m3u8"] }]]),
    allowlist: [],
    denylist: [],
    now: day("2027-01-02"),
    retentionDays: 14,
    staleDays: 30,
  });
  assert.equal(res.providerDomains.includes("old.example"), false);
  assert.ok(res.history.domains["old.example"]);
  assert.deepEqual(res.removed.includes("old.example"), true);
});

test("provider render and parse round trip", () => {
  const text = renderProvider(["zhixunkeji.xyz", "doudou520.online", "zhixunkeji.xyz"]);
  assert.match(text, /payload:/);
  assert.deepEqual(parseProviderRoots(text), ["doudou520.online", "zhixunkeji.xyz"]);
  assert.throws(() => renderProvider([]), /empty provider/);
});

test("root files strip comments and normalize", () => {
  assert.deepEqual(normalizeRootFile("# x\nWeiLaiYunFu.xyz.\n\nwobiuy.cn # comment\n"), ["weilaiyunfu.xyz", "wobiuy.cn"]);
});

test("selectProviderDomains uses retention days for auto entries", () => {
  const history = {
    domains: {
      "a.example": { allowlisted: false, last_seen: "2027-01-01" },
      "b.example": { allowlisted: true, last_seen: "2026-01-01" },
    },
  };
  assert.deepEqual(selectProviderDomains(history, { now: day("2027-01-02"), retentionDays: 14 }), ["a.example", "b.example"]);
});
