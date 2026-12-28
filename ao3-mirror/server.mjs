// AO3 只读反代 — Render 免费 Web Service 版（Node 18+，零依赖）
//
// 针对「老是超时」做的四处改动：
//   1. 单次回源 12s → 20s，且总预算 27s 内允许自动重试一次（AO3 偶尔 7–13s 才回）
//   2. 回源失败时先吐**过期缓存**（stale-if-error，最长 6 小时），不再直接 503
//   3. 缓存 TTL 30 分钟、500 条；命中率更高
//   4. 自带 keeplive：Render 免费实例 15 分钟无流量会休眠，这里每 10 分钟自 ping 一次
//      （用 RENDER_EXTERNAL_URL，Render 会注入；本地/别处不设就不启用）
//   5. 同源 302（如 ?view_adult=true）内部跟随，少一次往返
import http from "node:http";

const UPSTREAM = process.env.UPSTREAM || "https://archiveofourown.org";
const PORT = Number(process.env.PORT || 10000);
const TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS || 20000);
const TOTAL_BUDGET_MS = Number(process.env.TOTAL_BUDGET_MS || 27000);
const CACHE_TTL_MS = Number(process.env.CACHE_TTL_MS || 30 * 60 * 1000);
const STALE_TTL_MS = 6 * 60 * 60 * 1000;
const CACHE_MAX_ENTRIES = 500;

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
  if (hit.expires >= Date.now()) { cache.delete(key); cache.set(key, hit); return { entry: hit, fresh: true }; }
  if (Date.now() - hit.expires < STALE_TTL_MS) return { entry: hit, fresh: false };
  cache.delete(key);
  return null;
}
function cachePut(key, entry) {
  if (!cache.has(key) && cache.size >= CACHE_MAX_ENTRIES) {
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
<p>AO3 这次回得太慢，镜像没等到内容就先把你挡在这里。</p>
<p><a class="btn" href="${origin}${target}">重试这个页面 →</a></p>
<p><small>入口：<a href="${origin}/">首页</a> · <a href="${origin}/invite_requests">邀请申请页</a></small></p>
<p><small>技术信息：<code>${target}</code> — ${reason}</small></p>
</body></html>`;
}

function send(res, status, headers, body) {
  res.writeHead(status, headers);
  res.end(body);
}

// 回源：预算内重试一次；同源 302 内部跟随（最多 2 跳）
async function fetchUpstream(initialUrl, init, method) {
  const deadline = Date.now() + TOTAL_BUDGET_MS;
  let url = initialUrl;
  let hops = 0;
  let lastErr = "";

  for (let attempt = 1; attempt <= 2; attempt++) {
    const remain = deadline - Date.now();
    if (remain < 1000) { lastErr = lastErr || "budget exhausted"; break; }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.min(TIMEOUT_MS, remain));
    try {
      let r = await fetch(url, { ...init, signal: ctrl.signal });
      clearTimeout(timer);

      // 同源 302/301 内部跟随（例如作品页的 ?view_adult=true）
      if ([301, 302, 303, 307, 308].includes(r.status) && method === "GET" && hops < 2) {
        const loc = r.headers.get("location") || "";
        try {
          const u2 = new URL(loc, url);
          if (u2.hostname.endsWith("archiveofourown.org")) {
            hops++;
            url = u2.toString();
            continue;
          }
        } catch { /* 非绝对 URL，忽略 */ }
      }

      // 429/5xx 视为可重试
      if ([429, 500, 502, 503, 504].includes(r.status) && attempt === 1) {
        lastErr = `HTTP ${r.status}`;
        await new Promise((x) => setTimeout(x, 600));
        continue;
      }
      return r;
    } catch (e) {
      clearTimeout(timer);
      lastErr = e.name === "AbortError" ? `超时 ${TIMEOUT_MS}ms` : e.message;
      if (attempt === 1) await new Promise((x) => setTimeout(x, 400));
    }
  }
  throw new Error(lastErr || "upstream failed");
}

const server = http.createServer(async (req, res) => {
  const origin = `https://${req.headers["x-forwarded-host"] || req.headers.host || "localhost"}`;
  const url = new URL(req.url, origin);

  if (url.pathname === "/healthz") {
    return send(res, 200, { "content-type": "text/plain" }, "ok");
  }

  const key = `${req.method} ${url.pathname}${url.search}`;

  // 1) 缓存：未过期直接给；过期了先记下，回源失败时兜底
  let stale = null;
  if (req.method === "GET") {
    const c = cacheGet(key);
    if (c && c.fresh) {
      return send(res, c.entry.status, { ...c.entry.headers, "x-mirror-cache": "HIT" }, c.entry.body);
    }
    if (c) stale = c.entry;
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

  // 3) 回源
  let upstream;
  try {
    upstream = await fetchUpstream(`${UPSTREAM}${url.pathname}${url.search}`, {
      method: req.method,
      headers,
      body,
      redirect: "manual",
    }, req.method);
  } catch (e) {
    if (stale) {
      return send(res, stale.status, { ...stale.headers, "x-mirror-cache": "STALE", "cache-control": "no-store" }, stale.body);
    }
    return send(res, 503, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      fallbackHtml(origin, `${url.pathname}${url.search}`, e.message));
  }

  // 4) 响应头
  const outHeaders = {};
  upstream.headers.forEach((v, k) => {
    if (!STRIP_RESPONSE.has(k.toLowerCase())) outHeaders[k] = v;
  });
  outHeaders["x-mirror-of"] = "archiveofourown.org";
  const ct = (outHeaders["content-type"] || "").toLowerCase();
  const isHtml = ct.includes("text/html");
  const cacheable = req.method === "GET" && upstream.status === 200 && isHtml;
  outHeaders["cache-control"] = cacheable ? "public, max-age=1800" : "no-store";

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

// —— 保活：Render 免费实例 15 分钟无请求会休眠，这里每 10 分钟自 ping 一次 ——
const selfUrl = process.env.RENDER_EXTERNAL_URL;
if (selfUrl) {
  const ping = () => fetch(`${selfUrl}/healthz`, { headers: { "user-agent": "ao3-mirror-keepalive" } }).catch(() => {});
  setInterval(ping, 10 * 60 * 1000).unref();
  setTimeout(ping, 30 * 1000).unref();
}
