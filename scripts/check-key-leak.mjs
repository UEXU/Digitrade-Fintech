#!/usr/bin/env node
// 检查前端打包产物里有没有泄露的密钥。
//
// 用法：
//   node scripts/check-key-leak.mjs dist                          # 部署前检查本地 build 结果
//   node scripts/check-key-leak.mjs https://www.auservice.com.au  # 部署后检查线上网站
//
// 发现问题时退出码为 1，可以直接放进 CI 或 npm run build 之后。

import { readdir, readFile, stat } from "node:fs/promises";
import { join, extname } from "node:path";

const PATTERNS = [
  { name: "Google API key (AQ. 服务账号绑定密钥)", re: /\bAQ\.[A-Za-z0-9_-]{30,}/g },
  { name: "Google API key (AIza)", re: /\bAIza[0-9A-Za-z_-]{35}/g },
  { name: "Supabase secret key", re: /\bsb_secret_[A-Za-z0-9_-]{10,}/g },
  { name: "OpenAI key", re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g },
  { name: "Anthropic key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
];
const JWT_RE = /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g;

function mask(s) {
  return s.length <= 12 ? s : `${s.slice(0, 8)}…${s.slice(-4)}`;
}

function scan(label, text) {
  const findings = [];
  for (const { name, re } of PATTERNS) {
    for (const m of text.matchAll(re)) findings.push(`${name}: ${mask(m[0])}`);
  }
  for (const m of text.matchAll(JWT_RE)) {
    try {
      const payload = JSON.parse(Buffer.from(m[0].split(".")[1], "base64url").toString("utf8"));
      if (payload.role === "service_role") findings.push(`Supabase service_role JWT: ${mask(m[0])}`);
    } catch {
      /* 不是合法 JWT，忽略 */
    }
  }
  return [...new Set(findings)].map((f) => `${label}  →  ${f}`);
}

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(p)));
    else if ([".js", ".mjs", ".html", ".map", ".json"].includes(extname(entry.name))) out.push(p);
  }
  return out;
}

async function scanDir(dir) {
  const files = await walk(dir);
  const findings = [];
  for (const f of files) findings.push(...scan(f, await readFile(f, "utf8")));
  return { count: files.length, findings };
}

async function scanSite(base) {
  const origin = new URL(base).origin;
  const queue = [new URL(base).href];
  const seen = new Set();
  const findings = [];
  while (queue.length > 0 && seen.size < 200) {
    const url = queue.shift();
    if (seen.has(url)) continue;
    seen.add(url);
    const res = await fetch(url);
    if (!res.ok) {
      console.warn(`跳过 ${url}（HTTP ${res.status}）`);
      continue;
    }
    const text = await res.text();
    findings.push(...scan(url, text));
    // 找出这个文件引用的其它 JS（index.html → index-*.js → 懒加载的页面 chunk）
    for (const m of text.matchAll(/["'(\s](\/?(?:assets\/)?[\w./-]+\.js)["')\s]/g)) {
      let ref = m[1];
      if (ref.startsWith("./")) ref = ref.slice(2);
      const abs = ref.startsWith("/")
        ? origin + ref
        : ref.startsWith("assets/")
        ? `${origin}/${ref}`
        : new URL(ref, url).href;
      if (abs.startsWith(origin) && !seen.has(abs)) queue.push(abs);
    }
  }
  return { count: seen.size, findings };
}

const target = process.argv[2] ?? "dist";
let result;
if (/^https?:\/\//.test(target)) {
  result = await scanSite(target);
} else {
  const info = await stat(target).catch(() => null);
  if (!info?.isDirectory()) {
    console.error(`找不到目录：${target}`);
    process.exit(2);
  }
  result = await scanDir(target);
}

if (result.findings.length > 0) {
  console.error(`❌ 在 ${result.count} 个文件里发现可能泄露的密钥：`);
  for (const f of result.findings) console.error(`   ${f}`);
  process.exit(1);
}
console.log(`✅ 已检查 ${result.count} 个文件，没有发现密钥。`);
