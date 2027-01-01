import { isIP } from "node:net";
import { getDomain } from "tldts";

const AD_SCRIPT_PATH_RE = /\/Common\/(?:tjtag[^/?#]*|ad-sdk[^/?#]*)\.js$/i;
const AD_API_PATH_RE = /\/api\/sdk\/ad(?:\/|$)|\/api\/adreco\/config\/?$/i;
const AD_HOST_RE = /(^|\.)(?:smartrecoedge|smartxreco)\.(?:com|net|cn)$/i;
const VIDEO_EXT_RE = /\.(?:m3u8|mpd|ts|m4s|mp4|key)$/i;
const ARTICLE_PATH_RE = /^\/archives\/\d+\/?$/;

export function parseHttpUrl(raw, base) {
  if (raw == null) return null;
  try {
    const url = base ? new URL(String(raw), base) : new URL(String(raw));
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url;
  } catch {
    return null;
  }
}

export function rootDomainOf(hostname) {
  if (!hostname) return null;
  const host = String(hostname).toLowerCase().replace(/\.$/, "");
  if (!host || isIP(host) !== 0) return null;
  const domain = getDomain(host, { allowPrivateDomains: false });
  return domain ? domain.toLowerCase() : null;
}

export function rootDomainFromUrl(raw, base) {
  const url = parseHttpUrl(raw, base);
  return url ? rootDomainOf(url.hostname) : null;
}

export function isDeniedRoot(root, denylistRoots) {
  if (!root) return true;
  const r = String(root).toLowerCase();
  return denylistRoots.some((d) => r === d || r.endsWith(`.${d}`));
}

/**
 * 只按视频资源扩展名判断。查询参数（auth_key 等）不参与判断，也不会写入输出。
 * crypt.key 以 .key 结尾，因此也包含在 VIDEO_EXT_RE 中。
 */
export function isVideoResourceUrl(raw, base) {
  const url = parseHttpUrl(raw, base);
  if (!url) return false;
  const path = url.pathname.toLowerCase();
  return VIDEO_EXT_RE.test(path);
}

export function videoKindOf(raw, base) {
  const url = parseHttpUrl(raw, base);
  if (!url) return null;
  const path = url.pathname.toLowerCase();
  if (path.endsWith(".m3u8")) return "m3u8";
  if (path.endsWith(".mpd")) return "mpd";
  if (path.endsWith(".key")) return "key";
  if (path.endsWith(".ts") || path.endsWith(".m4s") || path.endsWith(".mp4")) return "segment";
  return null;
}

export function isArticleUrl(raw, base) {
  const url = parseHttpUrl(raw, base);
  if (!url) return false;
  if (!/\.hjw01\.com$/i.test(url.hostname) && !/^hjw01\.com$/i.test(url.hostname)) return false;
  return ARTICLE_PATH_RE.test(url.pathname);
}

export function normalizeArticleUrl(raw, base) {
  const url = parseHttpUrl(raw, base);
  if (!url) return null;
  url.hash = "";
  url.search = "";
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url.href;
}

/** 抓取器内部跳过广告 SDK 与广告接口，避免 5 秒前贴广告拖慢正片分片加载。 */
export function shouldBlockInCrawler(raw) {
  const url = parseHttpUrl(raw);
  if (!url) return false;
  return (
    AD_SCRIPT_PATH_RE.test(url.pathname) ||
    AD_API_PATH_RE.test(url.pathname) ||
    AD_HOST_RE.test(url.hostname)
  );
}

/**
 * 从 m3u8 / mpd 文本中提取 URI（子清单、密钥、分片、初始化段）。
 * 返回绝对 URL；解析失败的条目直接忽略。
 */
export function parseManifestUris(text, manifestUrl) {
  if (typeof text !== "string" || !text) return [];
  const found = new Set();
  const add = (raw) => {
    if (!raw) return;
    const value = String(raw).trim();
    if (!value || /^(?:data:|blob:|skd:|#)/i.test(value)) return;
    const url = parseHttpUrl(value, manifestUrl);
    if (url) found.add(url.href);
  };

  let isMpd = false;
  try {
    isMpd = /\.mpd(?:$|[?#])/i.test(new URL(manifestUrl).href) || /<MPD[\s>]/i.test(text);
  } catch {
    isMpd = /<MPD[\s>]/i.test(text);
  }

  if (isMpd) {
    const attrRe = /\b(?:media|initialization|sourceURL|href)="([^"]+)"/gi;
    let m;
    while ((m = attrRe.exec(text)) !== null) add(m[1]);
    return [...found];
  }

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (!trimmed.startsWith("#")) {
      add(trimmed);
      continue;
    }
    if (/^#EXT-X-(?:KEY|MAP|MEDIA|I-FRAME-STREAM-INF|SESSION-KEY)/i.test(trimmed)) {
      const uriRe = /URI="([^"]+)"/gi;
      let m;
      while ((m = uriRe.exec(trimmed)) !== null) add(m[1]);
    }
  }
  return [...found];
}

export function splitList(value) {
  if (Array.isArray(value)) return value.flatMap(splitList);
  return String(value || "")
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function parseNonNegativeInt(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number.parseInt(String(value), 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function parsePositiveInt(value, fallback) {
  const n = parseNonNegativeInt(value, fallback);
  return n > 0 ? n : fallback;
}

export function parseRatio(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : fallback;
}

export function parseBool(value, fallback = false) {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  const s = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  return fallback;
}

export function envOrDefault(env, key, fallback) {
  const v = env[key];
  return v === undefined || v === null || String(v).trim() === "" ? fallback : String(v).trim();
}

export function hostnameOf(raw, base) {
  const url = parseHttpUrl(raw, base);
  return url ? url.hostname.toLowerCase() : null;
}
