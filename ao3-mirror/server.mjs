// AO3 只读反代 — Render 免费 Web Service 版（Node 18+，零依赖）
//
// 两个出口：主通道直连 AO3（8s），失败/限流则改用「中继站」（Netlify 反代站）再取一次（18s）
// 总耗时上限 ~26s，避免被 Render 边缘掐断。中继站是同一个代码的另一套出口 IP，
// 因为 AO3（Cloudflare）对数据中心 IP 是间歇性限流：同一请求这家 429、那家可能通。
//
// 其余：30 分钟内存缓存（500 条）、过期缓存兜底（stale-if-error 6h）、
//      同源 302 内部跟随、10 分钟自 ping 保活（防 Render 15 分钟休眠）。
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const UPSTREAM = process.env.UPSTREAM || "https://archiveofourown.org";
const PORT = Number(process.env.PORT || 10000);
const PRIMARY_TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS || 8000);
const RELAY_TIMEOUT_MS = Number(process.env.RELAY_TIMEOUT_MS || 20000);
const CACHE_TTL_MS = Number(process.env.CACHE_TTL_MS || 30 * 60 * 1000);
const STALE_TTL_MS = 6 * 60 * 60 * 1000;
const CACHE_MAX_ENTRIES = 500;

// 中继站：另一个免费出口（Netlify 反代站）。可用环境变量 RELAY_BASES 覆盖/追加（逗号分隔）。
const DEFAULT_RELAYS = ["https://ao3-read-1798425487.netlify.app"];
const RELAY_BASES = (process.env.RELAY_BASES || DEFAULT_RELAYS.join(","))
  .split(",").map((s) => s.trim()).filter(Boolean);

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

// ── 访问日志（默认关闭）──────────────────────────────────────────
// LOG_ADMIN_TOKEN：开启日志查看接口及其 Bearer 口令（至少 16 字符）。
// LOG_FILE：JSONL 文件位置；Render 免费实例的磁盘不是永久存储，实例重建会丢。
// LOG_MAX_BYTES：单文件上限，超过后轮换成 .1 备份，只保留两份。
const LOG_ADMIN_TOKEN = process.env.LOG_ADMIN_TOKEN || "";
const LOG_FILE = process.env.LOG_FILE || "/tmp/ao3-access.jsonl";
const LOG_MAX_BYTES = Number(process.env.LOG_MAX_BYTES || 4 * 1024 * 1024);
let logQueue = Promise.resolve();

function jsonlWrite(line) {
  logQueue = logQueue.then(async () => {
    try {
      const st = await fs.promises.stat(LOG_FILE).catch(() => null);
      if (st && st.size >= LOG_MAX_BYTES) {
        await fs.promises.rename(LOG_FILE, `${LOG_FILE}.1`).catch(() => {});
      }
      await fs.promises.appendFile(LOG_FILE, line, "utf8");
    } catch (e) {
      console.error("[ao3-mirror] log write failed:", e.message);
    }
  });
  return logQueue;
}

function safeTokenEqual(given, want) {
  if (!given || !want) return false;
  const a = Buffer.from(given), b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function trustedClientIp(req) {
  // Render 在边缘填充 x-forwarded-for，最左侧是客户端；不要把原始用户伪造值写进日志。
  // 如果部署在别的/直连环境，这个假设需要再改；默认只信 Render 的代理头。
  const h = req.headers;
  const raw = String(h["x-forwarded-for"] || h["x-real-ip"] || "").split(",")[0].trim();
  return raw || req.socket.remoteAddress || "";
}

function recordAccess(req, url, status, startedAt, extra = {}) {
  if (!LOG_ADMIN_TOKEN) return; // 默认关闭
  if (req.headers["user-agent"] === "ao3-mirror-keepalive") return; // 不记录自身的保活探针
  const rec = {
    ts: new Date().toISOString(),
    ip: trustedClientIp(req),
    method: req.method,
    path: url.pathname,
    // 工作搜索词等 query 可能含用户输入，日志本身只保存在受保护的存储里；
    // 如果不想保存 query，把 LOG_QUERY 设为 0。
    query: process.env.LOG_QUERY === "0" ? undefined : url.search,
    status,
    ms: Date.now() - startedAt,
    referer: req.headers.referer || "",
    ua: String(req.headers["user-agent"] || "").slice(0, 300),
    ...extra,
  };
  jsonlWrite(JSON.stringify(rec) + "\n");
}

async function readRecentLogs(url) {
  const since = Number(url.searchParams.get("since_ms") || 0);
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 100), 1), 1000);
  const chunks = [];
  for (const p of [`${LOG_FILE}.1`, LOG_FILE]) {
    try { chunks.push(await fs.promises.readFile(p, "utf8")); } catch { /* 文件不存在 */ }
  }
  const out = [];
  for (const line of chunks.join("").split("\n")) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      if (!since || Date.parse(rec.ts) >= since) out.push(rec);
    } catch { /* 半截行 */ }
  }
  out.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
  return out.slice(0, limit);
}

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

const RETRYABLE = new Set([429, 500, 502, 503, 504]);

// 单个出口：一次请求 + 同源 302 内部跟随（最多 2 跳）
async function fetchVia(base, pathAndQuery, init, timeoutMs, method) {
  const deadline = Date.now() + timeoutMs;
  let url = `${base}${pathAndQuery}`;
  let hops = 0;
  for (;;) {
    const remain = deadline - Date.now();
    if (remain < 800) throw new Error("timeout");
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), remain);
    let r;
    try {
      r = await fetch(url, { ...init, signal: ctrl.signal });
    } catch (e) {
      clearTimeout(timer);
      throw new Error(e.name === "AbortError" ? `超时 ${timeoutMs}ms` : e.message);
    }
    clearTimeout(timer);

    if ([301, 302, 303, 307, 308].includes(r.status) && method === "GET" && hops < 2) {
      const loc = r.headers.get("location") || "";
      try {
        const next = new URL(loc, url);
        const host = next.hostname;
        if (host.endsWith("archiveofourown.org") || RELAY_BASES.some((b) => next.origin === new URL(b).origin)) {
          hops++;
          url = next.toString();
          continue;
        }
      } catch { /* 非绝对 URL，直接返回给浏览器改写 */ }
    }
    return r;
  }
}

const server = http.createServer(async (req, res) => {
  const startedAt = Date.now();
  const origin = `https://${req.headers["x-forwarded-host"] || req.headers.host || "localhost"}`;
  const url = new URL(req.url, origin);

  if (url.pathname === "/healthz") {
    return send(res, 200, { "content-type": "text/plain" }, "ok");
  }

  // 日志查看接口：必须带 LOG_ADMIN_TOKEN；绝不在公开页面暴露日志或 query。
  if (url.pathname === "/__admin/logs") {
    if (!LOG_ADMIN_TOKEN) return send(res, 404, { "content-type": "text/plain" }, "not found");
    const auth = String(req.headers.authorization || "");
    const given = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!safeTokenEqual(given, LOG_ADMIN_TOKEN)) {
      return send(res, 401, { "content-type": "application/json", "cache-control": "no-store" }, JSON.stringify({ error: "unauthorized" }));
    }
    const logs = await readRecentLogs(url);
    return send(res, 200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }, JSON.stringify({ count: logs.length, logs }));
  }

  const key = `${req.method} ${url.pathname}${url.search}`;

  // 1) 缓存
  let stale = null;
  if (req.method === "GET") {
    const c = cacheGet(key);
    if (c && c.fresh) {
      recordAccess(req, url, c.entry.status, startedAt, { cache: "HIT" });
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

  let body = null;
  if (!["GET", "HEAD"].includes(req.method)) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    body = Buffer.concat(chunks);
  }

  // 3) 回源：GET/HEAD 走「并行竞速」——主通道(8s) 与 中继站(20s) 同时发，谁先回 200 用谁；
  //    多个出口同时试，AO3 间歇性限流某一家时另一家往往能通，且不用把超时相加。
  const init = { method: req.method, headers: { ...headers, referer: `${UPSTREAM}/` }, body, redirect: "manual" };
  let upstream = null;
  let fromRelay = false;
  let lastErr = "";

  const isRead = req.method === "GET" || req.method === "HEAD";
  const channels = isRead
    ? [{ base: UPSTREAM, ms: PRIMARY_TIMEOUT_MS, relay: false },
       ...RELAY_BASES.map((b) => ({ base: b, ms: RELAY_TIMEOUT_MS, relay: true }))]
    : [{ base: UPSTREAM, ms: PRIMARY_TIMEOUT_MS, relay: false }];

  if (isRead && channels.length > 1) {
    const racers = channels.map(async (ch) => {
      const r = await fetchVia(ch.base, `${url.pathname}${url.search}`, init, ch.ms, req.method);
      if (RETRYABLE.has(r.status)) throw new Error(`HTTP ${r.status}`);
      return { r, relay: ch.relay };
    });
    try {
      const win = await Promise.any(racers);
      upstream = win.r;
      fromRelay = win.relay;
    } catch (e) {
      lastErr = (e && e.errors ? e.errors.map((x) => x.message).join(" / ") : e.message) || "all channels failed";
    }
  } else {
    for (const ch of channels) {
      try {
        const r = await fetchVia(ch.base, `${url.pathname}${url.search}`, init, ch.ms, req.method);
        if (RETRYABLE.has(r.status)) { lastErr = `HTTP ${r.status}`; continue; }
        upstream = r;
        fromRelay = ch.relay;
        break;
      } catch (e) {
        lastErr = e.message;
      }
    }
  }

  if (!upstream) {
    if (stale) {
      recordAccess(req, url, stale.status, startedAt, { cache: "STALE", error: lastErr });
      return send(res, stale.status, { ...stale.headers, "x-mirror-cache": "STALE", "cache-control": "no-store" }, stale.body);
    }
    recordAccess(req, url, 503, startedAt, { cache: "MISS", error: lastErr });
    return send(res, 503, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      fallbackHtml(origin, `${url.pathname}${url.search}`, lastErr || "upstream failed"));
  }

  // 4) 响应头
  const outHeaders = {};
  upstream.headers.forEach((v, k) => {
    if (!STRIP_RESPONSE.has(k.toLowerCase())) outHeaders[k] = v;
  });
  outHeaders["x-mirror-of"] = fromRelay ? "relay" : "archiveofourown.org";
  const ct = (outHeaders["content-type"] || "").toLowerCase();
  const isHtml = ct.includes("text/html");
  const cacheable = req.method === "GET" && upstream.status === 200 && isHtml;
  outHeaders["cache-control"] = cacheable ? "public, max-age=1800" : "no-store";

  const loc = outHeaders["location"];
  if (loc) {
    outHeaders["location"] = loc
      .replace(/https?:\/\/(?:www\.)?archiveofourown\.org/gi, origin)
      .replace(new RegExp(RELAY_BASES.map((b) => b.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g"), origin);
  }

  // 5) 响应体
  if (!isHtml) {
    const buf = Buffer.from(await upstream.arrayBuffer());
    if (cacheable) cachePut(key, { status: upstream.status, headers: outHeaders, body: buf, expires: Date.now() + CACHE_TTL_MS });
    recordAccess(req, url, upstream.status, startedAt, { cache: "MISS", via: fromRelay ? "relay" : "primary" });
    return send(res, upstream.status, { ...outHeaders, "x-mirror-cache": "MISS" }, buf);
  }

  let text = await upstream.text();
  // 中继站返回的 HTML 里可能带它自己的域名，也一并改回本镜像
  for (const b of RELAY_BASES) text = text.split(b).join(origin);
  text = rewriteHtml(text, origin);
  const buf = Buffer.from(text, "utf8");
  if (cacheable) cachePut(key, { status: upstream.status, headers: outHeaders, body: buf, expires: Date.now() + CACHE_TTL_MS });
  recordAccess(req, url, upstream.status, startedAt, { cache: "MISS", via: fromRelay ? "relay" : "primary" });
  send(res, upstream.status, { ...outHeaders, "x-mirror-cache": "MISS" }, buf);
});

server.listen(PORT, () => console.log(`[ao3-mirror] listening on ${PORT} -> ${UPSTREAM} (relays: ${RELAY_BASES.join(", ")})`));

// 保活：Render 免费实例 15 分钟无请求会休眠
const selfUrl = process.env.RENDER_EXTERNAL_URL;
if (selfUrl) {
  const ping = () => fetch(`${selfUrl}/healthz`, { headers: { "user-agent": "ao3-mirror-keepalive" } }).catch(() => {});
  setInterval(ping, 10 * 60 * 1000).unref();
  setTimeout(ping, 30 * 1000).unref();
}
