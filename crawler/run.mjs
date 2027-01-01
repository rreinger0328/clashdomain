import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import {
  envOrDefault,
  isArticleUrl,
  isDeniedRoot,
  isVideoResourceUrl,
  normalizeArticleUrl,
  parseBool,
  parseHttpUrl,
  parseManifestUris,
  parseNonNegativeInt,
  parsePositiveInt,
  parseRatio,
  rootDomainOf,
  shouldBlockInCrawler,
  splitList,
  videoKindOf,
} from "./lib/video.mjs";
import {
  dateInTimeZone,
  mergeHistory,
  normalizeRootFile,
  parseProviderRoots,
  renderProvider,
} from "./lib/store.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const env = process.env;
const log = (...args) => console.log(`[${new Date().toISOString()}]`, ...args);

function readConfig() {
  const targetBaseUrl = envOrDefault(env, "TARGET_BASE_URL", "https://www.hjw01.com");
  const base = parseHttpUrl(targetBaseUrl);
  if (!base) throw new Error("TARGET_BASE_URL is not a valid http(s) URL");
  const providerPath = envOrDefault(env, "PROVIDER_PATH", "rules/hjw01-video.yaml");
  return {
    targetBaseUrl: base.origin,
    discoveryPaths: splitList(envOrDefault(env, "DISCOVERY_PATHS", "/order/hot/,/category/hjll/,/")),
    fallbackArticles: splitList(envOrDefault(env, "FALLBACK_ARTICLES", "https://www.hjw01.com/archives/201049/")),
    articleUrlsOverride: splitList(env.ARTICLE_URLS || ""),
    maxArticles: parsePositiveInt(env.MAX_ARTICLES, 6),
    playWaitMs: parsePositiveInt(env.PLAY_WAIT_MS, 10000),
    navigationTimeoutMs: parsePositiveInt(env.NAVIGATION_TIMEOUT_MS, 45000),
    playerTimeoutMs: parsePositiveInt(env.PLAYER_TIMEOUT_MS, 25000),
    retentionDays: parseNonNegativeInt(env.RETENTION_DAYS, 14),
    staleDays: parsePositiveInt(env.STALE_DAYS, 30),
    minVerifiedDomains: parsePositiveInt(env.MIN_VERIFIED_DOMAINS, 1),
    maxRemoveRatio: parseRatio(env.MAX_REMOVE_RATIO, 0.5),
    dryRun: parseBool(env.DRY_RUN, false),
    forcePublish: parseBool(env.FORCE_PUBLISH, false),
    timeZone: envOrDefault(env, "TZ", "Asia/Shanghai"),
    providerPath,
    proxy: proxyFromEnv(env),
    browserPath: envOrDefault(env, "CRAWL_BROWSER_PATH", ""),
    userAgent: envOrDefault(
      env,
      "CRAWL_USER_AGENT",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
    ),
  };
}

function proxyFromEnv(source) {
  const raw = (source.CRAWL_PROXY_URL || "").trim();
  if (raw) {
    let u;
    try {
      u = raw.includes("://") ? new URL(raw) : new URL(`http://${raw}`);
    } catch {
      throw new Error("CRAWL_PROXY_URL is not a valid proxy URL");
    }
    const proxy = { server: `${u.protocol}//${u.host}` };
    if (u.username) proxy.username = decodeURIComponent(u.username);
    if (u.password) proxy.password = decodeURIComponent(u.password);
    return proxy;
  }
  const server = (source.CRAWL_PROXY_SERVER || "").trim();
  if (!server) return undefined;
  const proxy = { server: /^[a-z][a-z0-9+.-]*:\/\//i.test(server) ? server : `http://${server}` };
  if (source.CRAWL_PROXY_USERNAME) proxy.username = source.CRAWL_PROXY_USERNAME;
  if (source.CRAWL_PROXY_PASSWORD) proxy.password = source.CRAWL_PROXY_PASSWORD;
  return proxy;
}

async function readTextIfExists(file) {
  try {
    return await fs.readFile(file, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
}

async function dismissAgeGate(page) {
  let clicked = false;
  for (let i = 0; i < 12; i++) {
    const gate = page.locator(".age-gate").first();
    let visible = false;
    try {
      visible = (await gate.count()) > 0 && (await gate.isVisible());
    } catch {
      visible = false;
    }
    if (!visible) break;
    const button = page.locator(".age-gate__confirm").first();
    try {
      if ((await button.count()) > 0 && (await button.isVisible())) {
        await button.click({ timeout: 2500 });
        clicked = true;
      }
    } catch {
      // 年龄提示可能刚好被页面自己关闭，下一轮再确认。
    }
    await page.waitForTimeout(350);
  }
  return clicked;
}

async function discoverCandidates(context, cfg) {
  const found = new Set();
  for (const p of cfg.discoveryPaths) {
    const target = new URL(p, cfg.targetBaseUrl).href;
    const page = await context.newPage();
    try {
      await page.goto(target, { waitUntil: "domcontentloaded", timeout: cfg.navigationTimeoutMs });
      for (let attempt = 0; attempt < 6; attempt++) {
        await page.waitForTimeout(1800);
        let hrefs = [];
        try {
          hrefs = await page.$$eval("a[href]", (els) => els.map((el) => el.getAttribute("href") || ""));
        } catch {
          hrefs = [];
        }
        for (const href of hrefs) {
          if (isArticleUrl(href, page.url())) {
            const normalized = normalizeArticleUrl(href, page.url());
            if (normalized) found.add(normalized);
          }
        }
        if (found.size >= cfg.maxArticles * 3) break;
      }
      log(`discovery ${p}: total candidates=${found.size}`);
    } catch (err) {
      log(`discovery ${p} failed: ${sanitizeError(err)}`);
    } finally {
      await page.close().catch(() => {});
    }
  }
  return [...found];
}

function sanitizeError(err) {
  const text = err && err.message ? err.message : String(err);
  return text
    .replace(/\u001b\[[0-9;]*m/g, "")
    .replace(/\s+/g, " ")
    .replace(/([?&](?:auth_key|token|sign|key)=)[^&\s]+/gi, "$1***")
    .trim()
    .slice(0, 500);
}

function normalizeManualArticles(list) {
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (!isArticleUrl(item)) {
      log(`ignored non-article URL override: ${String(item).slice(0, 160)}`);
      continue;
    }
    const u = normalizeArticleUrl(item);
    if (u && !seen.has(u)) {
      seen.add(u);
      out.push(u);
    }
  }
  return out;
}

function recordVideoUrl(observed, raw, evidence, denylist) {
  const url = parseHttpUrl(raw);
  if (!url || !isVideoResourceUrl(url.href)) return;
  const kind = videoKindOf(url.href);
  if (!kind) return;
  const root = rootDomainOf(url.hostname);
  if (!root || isDeniedRoot(root, denylist)) return;
  let entry = observed.get(root);
  if (!entry) {
    entry = { root, hosts: new Set(), evidence: new Set() };
    observed.set(root, entry);
  }
  entry.hosts.add(url.hostname.toLowerCase());
  entry.evidence.add(evidence === "manifest" ? `manifest:${kind}` : kind);
}

async function videoState(page) {
  try {
    return await page.evaluate(() => {
      const v = document.querySelector(".dplayer video");
      if (!v) return { exists: false, paused: true, currentTime: 0, duration: null, readyState: 0, error: null };
      return {
        exists: true,
        paused: v.paused,
        currentTime: Math.round(v.currentTime * 10) / 10,
        duration: Number.isFinite(v.duration) ? Math.round(v.duration * 10) / 10 : null,
        readyState: v.readyState,
        error: v.error ? v.error.code : null,
      };
    });
  } catch {
    return { exists: false, paused: true, currentTime: 0, duration: null, readyState: 0, error: null };
  }
}

async function clickPlay(page, player) {
  const button = page.locator(".dplayer .dplayer-play-icon").first();
  try {
    if ((await button.count()) > 0 && (await button.isVisible())) {
      await button.click({ timeout: 4000 });
      return true;
    }
  } catch {
    // 退化到点击播放器中央。
  }
  try {
    const box = await player.boundingBox();
    if (box) {
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      return true;
    }
  } catch {
    // 某些页面布局变化时拿不到 box，算作未点击成功。
  }
  return false;
}

async function crawlArticle(context, url, cfg, denylist) {
  const observed = new Map();
  const page = await context.newPage();
  const pendingManifestReads = [];
  const onResponse = (response) => {
    let videoUrl;
    try {
      videoUrl = response.url();
    } catch {
      return;
    }
    if (!isVideoResourceUrl(videoUrl)) return;
    const status = response.status();
    if (status !== 200 && status !== 206) return;
    const kind = videoKindOf(videoUrl);
    if (!kind) return;
    recordVideoUrl(observed, videoUrl, "network", denylist);
    if (kind === "m3u8" || kind === "mpd") {
      pendingManifestReads.push(
        (async () => {
          try {
            const text = await response.text();
            for (const uri of parseManifestUris(text, videoUrl)) {
              recordVideoUrl(observed, uri, "manifest", denylist);
            }
          } catch {
            // 清单正文读取失败时仍保留已捕获的清单/分片域名。
          }
        })(),
      );
    }
  };
  page.on("response", onResponse);

  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: cfg.navigationTimeoutMs });
    await page.waitForTimeout(1800);
    await dismissAgeGate(page);
    await page.waitForSelector(".dplayer", { timeout: cfg.playerTimeoutMs });
    await page.waitForTimeout(800);
    await dismissAgeGate(page);

    const player = page.locator(".dplayer").first();
    await player.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(800);

    let state = await videoState(page);
    if (state.paused) {
      await clickPlay(page, player);
      await page.waitForTimeout(cfg.playWaitMs);
      await Promise.allSettled(pendingManifestReads);
      state = await videoState(page);
    }

    // 首次点击被年龄提示/广告状态拦住时再补一次点击，多等半轮。
    if (state.paused) {
      await dismissAgeGate(page);
      await clickPlay(page, player);
      await page.waitForTimeout(Math.min(6000, cfg.playWaitMs));
      await Promise.allSettled(pendingManifestReads);
      state = await videoState(page);
    }

    return { url, hasPlayer: true, observed, state };
  } finally {
    page.off("response", onResponse);
    await page.close().catch(() => {});
  }
}

function summarizeObservations(observations) {
  return [...observations.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([root, obs]) => ({
      root,
      hosts: [...obs.hosts].sort(),
      evidence: [...obs.evidence].sort(),
    }));
}

async function appendStepSummary(cfg, summary, errorText) {
  const file = env.GITHUB_STEP_SUMMARY;
  if (!file) return;
  const lines = [];
  if (errorText) {
    lines.push("## hjw01-video-rules 运行失败", "", "```", errorText, "```", "");
  } else {
    lines.push(`## hjw01-video-rules ${summary.date}`, "");
    lines.push(`- 打开文章：${summary.attempted}，其中含播放器：${summary.videoArticles}`);
    lines.push(`- 本次观察到视频根域名：${summary.observed.join(", ") || "无"}`);
    lines.push(`- 新增：${summary.added.join(", ") || "无"}`);
    lines.push(`- 移除：${summary.removed.join(", ") || "无"}`);
    lines.push(`- provider 根域名（${summary.providerDomains.length}）：${summary.providerDomains.join(", ")}`);
    if (summary.dryRun) lines.push("- **DRY_RUN：本次未写入任何文件**");
    lines.push("");
  }
  await fs.appendFile(file, lines.join("\n"), "utf8").catch(() => {});
}

async function main() {
  const cfg = readConfig();
  const now = new Date();
  const date = dateInTimeZone(now, cfg.timeZone);

  const [allowText, denyText] = await Promise.all([
    readTextIfExists(path.join(ROOT, "config", "allowlist.txt")),
    readTextIfExists(path.join(ROOT, "config", "denylist.txt")),
  ]);
  const allowlist = normalizeRootFile(allowText || "");
  const denylist = normalizeRootFile(denyText || "");

  const historyFile = path.join(ROOT, "data", "video-domains.json");
  const providerFile = path.resolve(ROOT, cfg.providerPath);
  if (!providerFile.startsWith(ROOT + path.sep)) throw new Error("PROVIDER_PATH escapes repository root");
  const lastRunFile = path.join(ROOT, "data", "last-run.json");

  let existingHistory = null;
  try {
    const text = await readTextIfExists(historyFile);
    if (text) existingHistory = JSON.parse(text);
  } catch (err) {
    throw new Error(`Cannot parse existing data/video-domains.json: ${sanitizeError(err)}`);
  }
  const previousProvider = parseProviderRoots((await readTextIfExists(providerFile)) || "");

  const launchOptions = {
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--autoplay-policy=no-user-gesture-required",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
    ],
  };
  if (cfg.browserPath) launchOptions.executablePath = cfg.browserPath;
  if (cfg.proxy) launchOptions.proxy = cfg.proxy;

  log(`start date=${date} tz=${cfg.timeZone} base=${cfg.targetBaseUrl} maxArticles=${cfg.maxArticles} dryRun=${cfg.dryRun} proxy=${cfg.proxy ? "on" : "off"}`);
  const browser = await chromium.launch(launchOptions);
  let observations;
  let attempted = 0;
  let videoArticles = 0;
  const articleSummaries = [];
  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 960 },
      locale: "zh-CN",
      timezoneId: cfg.timeZone,
      userAgent: cfg.userAgent,
    });
    await context.route("**/*", async (route) => {
      try {
        if (shouldBlockInCrawler(route.request().url())) await route.abort();
        else await route.continue();
      } catch {
        // 页面关闭或请求已取消时忽略。
      }
    });

    let candidates;
    if (cfg.articleUrlsOverride.length > 0) {
      candidates = normalizeManualArticles(cfg.articleUrlsOverride);
      log(`using ${candidates.length} manually supplied article URL(s)`);
    } else {
      const discovered = await discoverCandidates(context, cfg);
      const merged = [];
      const seen = new Set();
      for (const item of [...discovered, ...cfg.fallbackArticles]) {
        if (!isArticleUrl(item)) continue;
        const normalized = normalizeArticleUrl(item);
        if (normalized && !seen.has(normalized)) {
          seen.add(normalized);
          merged.push(normalized);
        }
      }
      candidates = merged;
    }

    const articleLimit = cfg.articleUrlsOverride.length > 0 ? candidates.length : cfg.maxArticles;
    const attemptLimit = cfg.articleUrlsOverride.length > 0 ? candidates.length : Math.min(candidates.length, cfg.maxArticles * 2);
    observations = new Map();

    for (const url of candidates) {
      if (videoArticles >= articleLimit || attempted >= attemptLimit) break;
      attempted += 1;
      let result;
      try {
        result = await crawlArticle(context, url, cfg, denylist);
      } catch (err) {
        result = { url, hasPlayer: false, observed: new Map(), state: null, error: sanitizeError(err) };
      }
      if (result.hasPlayer) videoArticles += 1;
      for (const [root, obs] of result.observed.entries()) {
        let total = observations.get(root);
        if (!total) {
          total = { root, hosts: new Set(), evidence: new Set() };
          observations.set(root, total);
        }
        for (const h of obs.hosts) total.hosts.add(h);
        for (const e of obs.evidence) total.evidence.add(e);
      }
      const roots = [...result.observed.keys()].sort();
      const state = result.state;
      log(
        `article ${attempted}/${attemptLimit} player=${result.hasPlayer} roots=${roots.join(",") || "-"} ` +
          `videoPaused=${state ? state.paused : "?"} currentTime=${state ? state.currentTime : "?"}` +
          (result.error ? ` error=${result.error}` : ""),
      );
      articleSummaries.push({
        url,
        hasPlayer: result.hasPlayer,
        roots,
        state: state || null,
        error: result.error || null,
      });
    }
    await context.close();
  } finally {
    await browser.close().catch(() => {});
  }

  const observedSummary = summarizeObservations(observations);
  if (observations.size === 0) {
    throw new Error("No verified video domains observed. Provider left untouched.");
  }
  if (observations.size < cfg.minVerifiedDomains) {
    throw new Error(`Only ${observations.size} verified video domain(s) observed, below MIN_VERIFIED_DOMAINS=${cfg.minVerifiedDomains}. Provider left untouched.`);
  }

  const merged = mergeHistory(existingHistory, {
    observations,
    allowlist,
    denylist,
    now,
    retentionDays: cfg.retentionDays,
    staleDays: cfg.staleDays,
    timeZone: cfg.timeZone,
  });

  const prevSet = new Set(previousProvider);
  const nextSet = new Set(merged.providerDomains);
  const added = merged.providerDomains.filter((d) => !prevSet.has(d));
  const removed = previousProvider.filter((d) => !nextSet.has(d));
  const removeRatio = previousProvider.length > 0 ? removed.length / previousProvider.length : 0;
  if (previousProvider.length > 0 && removeRatio > cfg.maxRemoveRatio && !cfg.forcePublish) {
    throw new Error(
      `Refusing to remove ${removed.length}/${previousProvider.length} domains (${(removeRatio * 100).toFixed(1)}% > ${(cfg.maxRemoveRatio * 100).toFixed(1)}%). ` +
        "Set FORCE_PUBLISH=true only after checking the crawl results.",
    );
  }

  const providerText = renderProvider(merged.providerDomains);
  const summary = {
    date,
    generatedAt: now.toISOString(),
    attempted,
    videoArticles,
    observed: observedSummary.map((o) => o.root),
    observations: observedSummary,
    added,
    removed,
    providerDomains: merged.providerDomains,
    dryRun: cfg.dryRun,
    articles: articleSummaries,
  };

  if (cfg.dryRun) {
    log(`DRY_RUN complete: provider roots=${merged.providerDomains.join(",")} added=${added.join(",") || "-"} removed=${removed.join(",") || "-"}`);
    console.log(providerText);
    await appendStepSummary(cfg, summary);
    return;
  }

  await fs.mkdir(path.dirname(historyFile), { recursive: true });
  await fs.mkdir(path.dirname(providerFile), { recursive: true });
  await fs.writeFile(historyFile, JSON.stringify(merged.history, null, 2) + "\n", "utf8");
  await fs.writeFile(providerFile, providerText, "utf8");
  await fs.writeFile(lastRunFile, JSON.stringify(summary, null, 2) + "\n", "utf8");
  await appendStepSummary(cfg, summary);
  log(`DONE providerRoots=${merged.providerDomains.length} (${merged.providerDomains.join(",")}) added=${added.join(",") || "-"} removed=${removed.join(",") || "-"}`);
}

main().catch(async (err) => {
  const message = sanitizeError(err);
  console.error(`CRAWL_FAILED: ${message}`);
  await appendStepSummary({}, null, message).catch(() => {});
  process.exitCode = 1;
});
