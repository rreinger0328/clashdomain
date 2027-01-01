import { isDeniedRoot } from "./video.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;

export function dateInTimeZone(date = new Date(), timeZone = "Asia/Shanghai") {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export function daysBetween(fromDate, toDate) {
  const a = Date.parse(`${fromDate}T00:00:00Z`);
  const b = Date.parse(`${toDate}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return Number.POSITIVE_INFINITY;
  return Math.floor((b - a) / DAY_MS);
}

function sortedUnique(values) {
  return [...new Set(values.filter(Boolean))].sort();
}

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value[Symbol.iterator] === "function" && typeof value !== "string") return [...value];
  return [];
}

export function selectProviderDomains(history, { now = new Date(), retentionDays = 14, timeZone = "Asia/Shanghai" } = {}) {
  const today = dateInTimeZone(now, timeZone);
  const domains = history?.domains || {};
  return Object.keys(domains)
    .filter((root) => {
      const entry = domains[root];
      if (!entry) return false;
      if (entry.allowlisted) return true;
      if (!entry.last_seen) return false;
      const age = daysBetween(entry.last_seen, today);
      return age >= 0 && age <= retentionDays;
    })
    .sort();
}

export function mergeHistory(
  existing,
  {
    observations = new Map(),
    allowlist = [],
    denylist = [],
    now = new Date(),
    retentionDays = 14,
    staleDays = 30,
    timeZone = "Asia/Shanghai",
  } = {},
) {
  const today = dateInTimeZone(now, timeZone);
  const nowIso = now.toISOString();
  const domains = {};
  for (const [root, raw] of Object.entries(existing?.domains || {})) {
    if (!root || !raw || typeof raw !== "object") continue;
    domains[root] = {
      first_seen: raw.first_seen || today,
      last_seen: raw.last_seen || today,
      last_run: raw.last_run || null,
      hit_runs: Number.isFinite(raw.hit_runs) ? raw.hit_runs : 0,
      evidence: sortedUnique(asArray(raw.evidence)),
      hosts: sortedUnique(asArray(raw.hosts)),
      allowlisted: raw.allowlisted === true,
      source: raw.source === "allowlist" || raw.allowlisted === true ? "allowlist" : "auto",
    };
  }

  const allowSet = new Set([...allowlist].map((d) => String(d).toLowerCase()).filter((d) => d && !isDeniedRoot(d, denylist)));
  for (const root of allowSet) {
    if (!domains[root]) {
      domains[root] = {
        first_seen: today,
        last_seen: today,
        last_run: null,
        hit_runs: 0,
        evidence: [],
        hosts: [],
        allowlisted: true,
        source: "allowlist",
      };
    } else {
      domains[root].allowlisted = true;
      domains[root].source = "allowlist";
    }
  }

  const existingNow = existing?.updated_at && Number.isFinite(Date.parse(existing.updated_at)) ? new Date(existing.updated_at) : now;
  const previousProvider = selectProviderDomains(existing, { now: existingNow, retentionDays, timeZone });

  for (const [rawRoot, obs] of observations.entries()) {
    const root = String(rawRoot || "").toLowerCase();
    if (!root || isDeniedRoot(root, denylist) || !obs) continue;
    const hosts = asArray(obs.hosts);
    const evidence = asArray(obs.evidence);
    if (hosts.length === 0 || evidence.length === 0) continue;
    const prev = domains[root];
    if (prev) {
      prev.last_seen = today;
      prev.last_run = nowIso;
      prev.hit_runs += 1;
      prev.hosts = sortedUnique([...prev.hosts, ...hosts]);
      prev.evidence = sortedUnique([...prev.evidence, ...evidence]);
      prev.allowlisted = prev.allowlisted || allowSet.has(root);
      prev.source = prev.allowlisted ? "allowlist" : "auto";
    } else {
      domains[root] = {
        first_seen: today,
        last_seen: today,
        last_run: nowIso,
        hit_runs: 1,
        evidence: sortedUnique(evidence),
        hosts: sortedUnique(hosts),
        allowlisted: allowSet.has(root),
        source: allowSet.has(root) ? "allowlist" : "auto",
      };
    }
  }

  for (const root of Object.keys(domains)) {
    const entry = domains[root];
    if (entry.allowlisted) continue;
    if (daysBetween(entry.last_seen, today) > staleDays) delete domains[root];
  }

  const sortedDomains = {};
  for (const root of Object.keys(domains).sort()) sortedDomains[root] = domains[root];
  const history = { version: 1, updated_at: nowIso, domains: sortedDomains };
  const providerDomains = selectProviderDomains(history, { now, retentionDays, timeZone });
  const prevSet = new Set(previousProvider);
  const nextSet = new Set(providerDomains);

  return {
    history,
    providerDomains,
    added: providerDomains.filter((d) => !prevSet.has(d)),
    removed: previousProvider.filter((d) => !nextSet.has(d)),
  };
}

export function renderProvider(domains) {
  const list = sortedUnique(domains);
  if (list.length === 0) throw new Error("Refusing to render an empty provider");
  return [
    "# Generated by hjw01-video-rules GitHub Actions. Do not edit by hand.",
    "payload:",
    ...list.map((domain) => `  - DOMAIN-SUFFIX,${domain}`),
    "",
  ].join("\n");
}

export function parseProviderRoots(text) {
  const roots = new Set();
  if (!text) return [];
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*-\s*DOMAIN-SUFFIX\s*,\s*([a-z0-9.-]+)\s*$/i.exec(line);
    if (m) roots.add(m[1].toLowerCase());
  }
  return [...roots].sort();
}

export function normalizeRootFile(text) {
  return sortedUnique(
    String(text || "")
      .split(/\r?\n/)
      .map((line) => line.replace(/#.*$/, "").trim().toLowerCase().replace(/\.$/, ""))
      .filter(Boolean),
  );
}
