import test from "node:test";
import assert from "node:assert/strict";
import {
  isArticleUrl,
  isDeniedRoot,
  isVideoResourceUrl,
  normalizeArticleUrl,
  parseManifestUris,
  rootDomainFromUrl,
  rootDomainOf,
  shouldBlockInCrawler,
  splitList,
  videoKindOf,
} from "../crawler/lib/video.mjs";

test("root domains collapse rotating CDN host prefixes", () => {
  assert.equal(rootDomainFromUrl("https://hls.weilaiyunfu.xyz/videos5/a.m3u8?auth_key=x"), "weilaiyunfu.xyz");
  assert.equal(rootDomainFromUrl("https://ts.zhixunkeji.xyz/a.ts"), "zhixunkeji.xyz");
  assert.equal(rootDomainFromUrl("https://ts3.zhixunkeji.xyz/a.ts"), "zhixunkeji.xyz");
  assert.equal(rootDomainFromUrl("https://tx-vv.doudou520.online/a.ts"), "doudou520.online");
  assert.equal(rootDomainFromUrl("https://hls.wobiuy.cn/a.m3u8"), "wobiuy.cn");
  assert.equal(rootDomainOf("13.251.61.233"), null);
  assert.equal(rootDomainOf("198.18.21.253"), null);
});

test("video resource detection only accepts media extensions", () => {
  assert.equal(isVideoResourceUrl("https://hls.weilaiyunfu.xyz/a.m3u8?auth_key=x"), true);
  assert.equal(isVideoResourceUrl("https://ts3.zhixunkeji.xyz/a.ts?auth_key=x"), true);
  assert.equal(isVideoResourceUrl("https://ts3.zhixunkeji.xyz/crypt.key?auth_key=x"), true);
  assert.equal(isVideoResourceUrl("https://cdn.example.com/init.mp4"), true);
  assert.equal(isVideoResourceUrl("https://cdn.example.com/seg.m4s"), true);
  assert.equal(isVideoResourceUrl("https://pic.hiqmu9.top/rr196/a.gif"), false);
  assert.equal(isVideoResourceUrl("https://d450.zgqqdllqu.cc/api/sdk/ad/request"), false);
  assert.equal(isVideoResourceUrl("https://api.znigddzwz.cc/v1/api/player-report/haijiaowang"), false);
  assert.equal(videoKindOf("https://x.test/a.m3u8"), "m3u8");
  assert.equal(videoKindOf("https://x.test/crypt.key"), "key");
  assert.equal(videoKindOf("https://x.test/a.ts"), "segment");
});

test("denylist uses registrable roots and subdomain suffixes", () => {
  assert.equal(isDeniedRoot("hiqmu9.top", ["hiqmu9.top"]), true);
  assert.equal(isDeniedRoot("pic.hiqmu9.top", ["hiqmu9.top"]), true);
  assert.equal(isDeniedRoot("hjw01.com", ["hjw01.com"]), true);
  assert.equal(isDeniedRoot("zhixunkeji.xyz", ["hiqmu9.top"]), false);
  assert.equal(isDeniedRoot("myzhixunkeji.xyz", ["zhixunkeji.xyz"]), false);
});

test("m3u8 parser finds relative segments and key URIs", () => {
  const text = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    '#EXT-X-KEY:METHOD=AES-128,URI="crypt.key?auth_key=abc"',
    "#EXTINF:5.0,",
    "seg0.ts?auth_key=1",
    "#EXTINF:5.0,",
    "https://ts3.zhixunkeji.xyz/videos5/seg1.ts?auth_key=2",
    "#EXT-X-ENDLIST",
  ].join("\n");
  const uris = parseManifestUris(text, "https://hls.weilaiyunfu.xyz/videos5/a.m3u8?auth_key=x");
  assert.ok(uris.includes("https://hls.weilaiyunfu.xyz/videos5/crypt.key?auth_key=abc"));
  assert.ok(uris.includes("https://hls.weilaiyunfu.xyz/videos5/seg0.ts?auth_key=1"));
  assert.ok(uris.includes("https://ts3.zhixunkeji.xyz/videos5/seg1.ts?auth_key=2"));
});

test("crawler route blocks ad SDK/API but never video CDN", () => {
  assert.equal(shouldBlockInCrawler("https://www.hjw01.com/usr/themes/haijiao3/assets/__base/js/Common/tjtag.3.4.11.min.js?v=1"), true);
  assert.equal(shouldBlockInCrawler("https://www.hjw01.com/usr/themes/haijiao3/assets/__base/js/Common/ad-sdk-v0.0.7.js?v=1"), true);
  assert.equal(shouldBlockInCrawler("https://d450.zgqqdllqu.cc/api/sdk/ad/request"), true);
  assert.equal(shouldBlockInCrawler("https://api.smartrecoedge.com/sdk/auto-loader.js"), true);
  assert.equal(shouldBlockInCrawler("https://hls.weilaiyunfu.xyz/videos5/a.m3u8?auth_key=x"), false);
  assert.equal(shouldBlockInCrawler("https://ts3.zhixunkeji.xyz/a.ts?auth_key=x"), false);
});

test("article URL detection and normalization", () => {
  const base = "https://www.hjw01.com/";
  assert.equal(isArticleUrl("/archives/201049/", base), true);
  assert.equal(isArticleUrl("https://www.hjw01.com/archives/201049?x=1#top", base), true);
  assert.equal(isArticleUrl("https://evil.example/archives/201049/", base), false);
  assert.equal(isArticleUrl("/category/hjll/", base), false);
  assert.equal(normalizeArticleUrl("/archives/201049?x=1#top", base), "https://www.hjw01.com/archives/201049/");
});

test("list helpers split comma/newline", () => {
  assert.deepEqual(splitList("a.com, b.com\nc.com\n\n"), ["a.com", "b.com", "c.com"]);
});
