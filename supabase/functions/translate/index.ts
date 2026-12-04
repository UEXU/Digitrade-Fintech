// supabase/functions/translate/index.ts
//
// 网站多语言翻译的服务器端代理。
// Gemini 密钥只存在 Supabase 的 secret 里（GEMINI_API_KEY），浏览器永远拿不到。
// 翻译缓存 public.translations 只由这里用 secret key 写入，前端只读。
//
// 部署：supabase functions deploy translate --no-verify-jwt
// （网站用的是 sb_publishable_ 新格式密钥，它不是 JWT，所以必须关掉 verify_jwt，
//   访问控制由下面的来源校验、批量上限和限流负责。）

import { createClient } from "npm:@supabase/supabase-js@2";
import { GoogleGenAI, Type } from "npm:@google/genai@1";

// ---------- 配置 ----------
const MODEL = Deno.env.get("GEMINI_MODEL") ?? "gemini-2.5-flash-lite";
const MAX_ITEMS = 40; // 与前端每批上限一致
const MAX_CHARS_PER_ITEM = 4000;
const MAX_TOTAL_CHARS = 30000;
const RATE_LIMIT_PER_MINUTE = 30; // 每个 IP 每分钟最多请求次数（单个函数实例内）

// 允许的目标语言。网站目前只有中文 / 英文。
const LOCALE_NAMES: Record<string, string> = { en: "English" };

const ALLOWED_ORIGINS = (
  Deno.env.get("ALLOWED_ORIGINS") ??
    "https://www.auservice.com.au,https://auservice.com.au,https://digitrade.auservice.com.au,http://localhost:3000"
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// ---------- 客户端 ----------
const GEMINI_API_KEY = Deno.env.get("GEMINI_API_KEY") ?? "";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";

function readSecretKey(): string {
  // 新格式密钥（sb_secret_...）放在 SUPABASE_SECRET_KEYS 这个 JSON 里；
  // 老项目退回到 SUPABASE_SERVICE_ROLE_KEY。
  const json = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (json) {
    try {
      const keys = JSON.parse(json) as Record<string, string>;
      if (keys.default) return keys.default;
      const first = Object.values(keys)[0];
      if (first) return first;
    } catch {
      // 忽略，走下面的兜底
    }
  }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
}

const SECRET_KEY = readSecretKey();
const ai = GEMINI_API_KEY ? new GoogleGenAI({ apiKey: GEMINI_API_KEY }) : null;
const db = SUPABASE_URL && SECRET_KEY
  ? createClient(SUPABASE_URL, SECRET_KEY, { auth: { persistSession: false } })
  : null;

// ---------- 工具函数 ----------

// cyrb53 —— 必须和前端完全一致，否则缓存对不上。
export function hashText(str: string, seed = 0): string {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

const HAS_CJK = /[一-鿿]/;

function normalizeLocale(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const base = value.toLowerCase().split("-")[0];
  return base in LOCALE_NAMES ? base : null;
}

function corsHeaders(origin: string | null): Record<string, string> {
  const allow = origin && ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

function json(body: unknown, status: number, headers: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, "Content-Type": "application/json" },
  });
}

// 简单的每 IP 限流（每个函数实例各自计数）。硬上限请在 Google Cloud 给密钥设每日配额。
const hits = new Map<string, { count: number; resetAt: number }>();
function isRateLimited(ip: string): boolean {
  const now = Date.now();
  const entry = hits.get(ip);
  if (!entry || entry.resetAt <= now) {
    hits.set(ip, { count: 1, resetAt: now + 60_000 });
    if (hits.size > 5000) {
      for (const [key, value] of hits) if (value.resetAt <= now) hits.delete(key);
    }
    return false;
  }
  entry.count++;
  return entry.count > RATE_LIMIT_PER_MINUTE;
}

type ValidRequest = { texts: string[]; locale: string };

function validate(body: unknown): ValidRequest | string {
  if (!body || typeof body !== "object") return "invalid_body";
  const { texts, locale } = body as { texts?: unknown; locale?: unknown };
  const loc = normalizeLocale(locale);
  if (!loc) return "unsupported_locale";
  if (!Array.isArray(texts) || texts.length === 0) return "texts_required";
  if (texts.length > MAX_ITEMS) return "too_many_texts";
  let total = 0;
  for (const t of texts) {
    if (typeof t !== "string" || t.length === 0) return "invalid_text";
    if (t.length > MAX_CHARS_PER_ITEM) return "text_too_long";
    if (!HAS_CJK.test(t)) return "text_not_chinese";
    total += t.length;
  }
  if (total > MAX_TOTAL_CHARS) return "batch_too_large";
  return { texts: texts as string[], locale: loc };
}

// ---------- Gemini ----------
async function translateWithGemini(texts: string[], locale: string): Promise<string[]> {
  if (!ai) throw new Error("GEMINI_API_KEY not set");
  const target = LOCALE_NAMES[locale];
  const prompt = `You are a professional translator for a Sino-Australia B2B consulting firm marketing site. Translate the following Chinese texts to ${target}.

Rules:
- Preserve newline characters (\\n) and any markdown formatting exactly.
- Keep ALL phrases inside quotation marks "" but render the quotes as standard ASCII quotes.
- Tone: confident, professional, consulting-grade. Avoid overly literal translation.
- Translate proper nouns like 数贸融 as "Digitrade".
- Return ONLY a JSON array of strings in the same order as input, with no commentary, no markdown fences.

Input (JSON array of source strings):
${JSON.stringify(texts)}`;

  const res = await ai.models.generateContent({
    model: MODEL,
    contents: prompt,
    config: {
      temperature: 0.2,
      responseMimeType: "application/json",
      responseSchema: { type: Type.ARRAY, items: { type: Type.STRING } },
    },
  });

  const raw = res.text ?? "";
  const match = raw.match(/\[[\s\S]*\]/);
  if (!match) throw new Error("Gemini returned malformed response");
  const parsed = JSON.parse(match[0]);
  if (!Array.isArray(parsed) || parsed.length !== texts.length) {
    throw new Error("Gemini response length mismatch");
  }
  return parsed.map((v) => String(v));
}

// ---------- 入口 ----------
Deno.serve(async (req) => {
  const origin = req.headers.get("origin");
  const cors = corsHeaders(origin);

  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405, cors);
  if (!origin || !ALLOWED_ORIGINS.includes(origin)) {
    return json({ error: "forbidden_origin" }, 403, cors);
  }

  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "unknown";
  if (isRateLimited(ip)) return json({ error: "rate_limited" }, 429, cors);

  if (!ai || !db) {
    console.error("translate: missing GEMINI_API_KEY or Supabase secret key");
    return json({ error: "server_not_configured" }, 500, cors);
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid_json" }, 400, cors);
  }

  const parsed = validate(body);
  if (typeof parsed === "string") return json({ error: parsed }, 400, cors);
  const { texts, locale } = parsed;

  const unique = Array.from(new Set(texts));
  const result = new Map<string, string>();

  // 1) 先查缓存；只信 source_text 与请求原文完全一致的行
  const hashes = unique.map((t) => hashText(t));
  const { data: cached, error: readError } = await db
    .from("translations")
    .select("source_hash, source_text, translated_text")
    .in("source_hash", hashes)
    .eq("locale", locale);
  if (readError) console.warn("translate: cache read failed", readError.message);
  const byHash = new Map(unique.map((t) => [hashText(t), t]));
  for (const row of cached ?? []) {
    const text = byHash.get(row.source_hash);
    if (text && row.source_text === text && row.translated_text) {
      result.set(text, row.translated_text);
    }
  }

  // 2) 缺的才调 Gemini，并写回缓存
  const missing = unique.filter((t) => !result.has(t));
  if (missing.length > 0) {
    let translated: string[];
    try {
      translated = await translateWithGemini(missing, locale);
    } catch (err) {
      console.error("translate: Gemini call failed", err);
      return json({ error: "translation_failed" }, 502, cors);
    }

    const rows: Array<{ source_hash: string; locale: string; source_text: string; translated_text: string }> = [];
    missing.forEach((text, i) => {
      const out = translated[i];
      if (!out) return;
      result.set(text, out);
      rows.push({ source_hash: hashText(text), locale, source_text: text, translated_text: out });
    });

    if (rows.length > 0) {
      const { error: writeError } = await db
        .from("translations")
        .upsert(rows, { onConflict: "source_hash,locale" });
      if (writeError) console.warn("translate: cache write failed", writeError.message);
    }
  }

  return json({ translations: texts.map((t) => result.get(t) ?? null) }, 200, cors);
});
