// AO3 只读反代 — Render 免费 Web Service 版（Node 18+，零依赖）
// 仓库根放本文件，Render 里 Build=留空 / Start=`node server.mjs` 即可。
// 自带内存缓存：同一个人气页面 10 分钟内只回源一次，省带宽、不被 AO3 限流。

import http from "node:http";

const UPSTREAM = process.env.UPSTREAM || "https://archiveofourown.org";
const PORT = Number(process.env.PORT || 10000);
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_ENTRIES = 200;
const TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS || 12000);

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const STRIP_REQUEST = new Set([
  "host", "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "content-length", "accept-encoding",
  "x-forwarded-for", "x-forwarded-proto", "x-real-ip", "cf-connecting-ip",
]);

const STRIP_RESPONSE = new Set([
  "connection", "keep-alive", "transfer-encoding", "content-encoding", "content-length",
  "content-security-policy", "content-security-policy-report-only", "strict-transport-security",
  "x-frame-options", "set-cookie", "alt-svc", "nel", "report-to",
]);

const cache = new Map();

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (hit.expires < Date.now()) { cache.delete(key); return null; }
  cache.delete(key); cache.set(key, hit); // LRU 置新
  return hit;
}
function cachePut(key, entry) {
  if (cache.size >= CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    cache.delete(oldest);
  }
  cache.set(key, entry);
}

function rewriteHtml(html, origin) {
  return html
    .replace(/https?:\/\/(?:www\.)?archiveofourown\.org/gi, origin)
    .replace(/(["'(=\s])\/\/(?:www\.)?archiveofourown\.org/gi, `$1${origin}`)
    .replace(/<link[^>]+rel=["']canonical["'][^>]*>/gi, "");
}

function fallbackHtml(origin, target, reason) {
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AO3 镜像 · 源站暂时没响应</title>
<style>body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;max-width:560px;margin:12vh auto;padding:0 20px;line-height:1.8;color:#222}
a.btn{display:inline-block;margin-top:14px;padding:9px 18px;background:#900;color:#fff;border-radius:6px;text-decoration:none}
code{background:#f2f2f2;padding:2px 6px;border-radius:4px;word-break:break-all}small{color:#777}</style></head><body>
<h2>源站暂时没响应（镜像回源失败）</h2>
<p>AO3 这次回得太慢，镜像没等到内容就先把你挡在这里，免得干等。</p>
<p><a class="btn" href="${origin}${target}">重试这个页面 →</a></p>
<p><small>入口：<a href="${origin}/">首页</a> · <a href="${origin}/invite_requests">邀请申请页</a></small></p>
<p><small>技术信息：<code>${target}</code> — ${reason}</small></p>
</body></html>`;
}

function send(res, status, headers, body) {
  res.writeHead(status, headers);
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const origin = `https://${req.headers["x-forwarded-host"] || req.headers.host || "localhost"}`;
  const url = new URL(req.url, origin);

  if (url.pathname === "/healthz") {
    return send(res, 200, { "content-type": "text/plain" }, "ok");
  }

  const key = `${req.method} ${url.pathname}${url.search}`;

  // 1) 缓存命中
  if (req.method === "GET") {
    const hit = cacheGet(key);
    if (hit) {
      return send(res, hit.status, { ...hit.headers, "x-mirror-cache": "HIT" }, hit.body);
    }
  }

  // 2) 请求头
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (!STRIP_REQUEST.has(k.toLowerCase()) && v !== undefined) headers[k] = v;
  }
  headers["user-agent"] = UA;
  headers["accept"] = headers["accept"] || "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
  headers["accept-language"] = headers["accept-language"] || "zh-CN,zh;q=0.9,en;q=0.8";
  headers["referer"] = `${UPSTREAM}/`;

  let body = null;
  if (!["GET", "HEAD"].includes(req.method)) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    body = Buffer.concat(chunks);
  }

  // 3) 回源（单次 12s 超时）
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  let upstream;
  try {
    upstream = await fetch(`${UPSTREAM}${url.pathname}${url.search}`, {
      method: req.method,
      headers,
      body,
      redirect: "manual",
      signal: ctrl.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    const reason = e.name === "AbortError" ? `超时 ${TIMEOUT_MS}ms` : e.message;
    return send(res, 503, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      fallbackHtml(origin, `${url.pathname}${url.search}`, reason));
  }
  clearTimeout(timer);

  // 4) 响应头
  const outHeaders = {};
  upstream.headers.forEach((v, k) => {
    if (!STRIP_RESPONSE.has(k.toLowerCase())) outHeaders[k] = v;
  });
  outHeaders["x-mirror-of"] = "archiveofourown.org";
  const ct = (outHeaders["content-type"] || "").toLowerCase();
  const isHtml = ct.includes("text/html");
  const cacheable = req.method === "GET" && upstream.status === 200 && isHtml;
  outHeaders["cache-control"] = cacheable ? "public, max-age=600" : "no-store";

  const loc = outHeaders["location"];
  if (loc) outHeaders["location"] = loc.replace(/https?:\/\/(?:www\.)?archiveofourown\.org/gi, origin);

  // 5) 响应体
  if (!isHtml) {
    const buf = Buffer.from(await upstream.arrayBuffer());
    if (cacheable) cachePut(key, { status: upstream.status, headers: outHeaders, body: buf, expires: Date.now() + CACHE_TTL_MS });
    return send(res, upstream.status, { ...outHeaders, "x-mirror-cache": "MISS" }, buf);
  }

  const text = rewriteHtml(await upstream.text(), origin);
  const buf = Buffer.from(text, "utf8");
  if (cacheable) cachePut(key, { status: upstream.status, headers: outHeaders, body: buf, expires: Date.now() + CACHE_TTL_MS });
  send(res, upstream.status, { ...outHeaders, "x-mirror-cache": "MISS" }, buf);
});

server.listen(PORT, () => console.log(`[ao3-mirror] listening on ${PORT} -> ${UPSTREAM}`));
