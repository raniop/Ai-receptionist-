// ── Ophir CRM proxy ──────────────────────────────────────────────────────────
// A tiny, dependency-free Node server that sits BETWEEN Dalit (the browser SPA)
// and the BituhOfir CRM API. It exists for one reason: security. The CRM
// credentials and service token live here on the server, NEVER in the browser,
// and a customer can only ever read THEIR OWN policy — and only after proving
// ownership with an SMS OTP.
//
// Flow the browser drives:
//   1. POST /api/crm/otp/send    { personId, phone }  → CRM sends an SMS code
//   2. POST /api/crm/otp/verify  { personId, code }   → on success we mint a
//      short-lived HMAC token scoped to that personId (10 min)
//   3. GET  /api/crm/policy      Authorization: Bearer <that token>
//      → we look the policy up by the personId INSIDE the token (the client
//        cannot ask for anyone else's) and return a sanitized view.
//
// Config comes from environment variables (see .env.example). Never commit .env.
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GoogleGenAI } from "@google/genai";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
// `ws` is CommonJS; its named exports aren't reachable via a default ESM import,
// so load it with require to get the WebSocketServer + WebSocket client classes.
const { WebSocketServer, WebSocket: WsClient } = require("ws");
import { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { startQuote, answerQuote } from "./quote.mjs";
import { officeStatus } from "./office-hours.mjs";
import { recordLead, handleLeadsRequest, onVacation } from "./leads.mjs";
import nodemailer from "nodemailer";

const {
  CRM_BASE_URL,
  CRM_USERNAME,
  CRM_PASSWORD,
  CRM_PROXY_PORT = "5055",
  // Cloud hosts (Render/Railway/Fly…) inject the port to bind on as PORT.
  PORT,
  CRM_SESSION_SECRET,
  CRM_ALLOW_ORIGIN = "http://localhost:5173",
  GEMINI_API_KEY,
  GEMINI_LIVE_MODEL = "gemini-3.8-live",
} = process.env;

// Gemini Live: the browser gets a short-lived EPHEMERAL token from us and connects
// to Google directly — the real API key never leaves the server.
const genai = GEMINI_API_KEY ? new GoogleGenAI({ apiKey: GEMINI_API_KEY }) : null;

// "Brain" options: a fast TEXT LLM answers instead of Gemini Live, so Dalit can
// reply much quicker (Gemini Live spends seconds generating audio we discard).
const { XAI_API_KEY } = process.env;
// The published xAI Voice Agent to relay the browser to (its realtime WebSocket).
const XAI_AGENT_ID = process.env.XAI_AGENT_ID || "agent_05PtvAaUJRwLjJid";
const BRAIN_FLASH_MODEL = process.env.BRAIN_FLASH_MODEL || "gemini-flash-lite-latest";
const BRAIN_GROK_MODEL = process.env.BRAIN_GROK_MODEL || "grok-4.20-0309-non-reasoning";

// Gemini tool declarations use UPPERCASE types; OpenAI/xAI want lowercase JSON Schema.
function lowerSchema(s) {
  if (!s || typeof s !== "object") return s;
  const out = Array.isArray(s) ? [] : {};
  for (const [k, v] of Object.entries(s)) {
    if (k === "type" && typeof v === "string") out[k] = v.toLowerCase();
    else if (v && typeof v === "object") out[k] = lowerSchema(v);
    else out[k] = v;
  }
  return out;
}

/** One brain turn. `messages` is our neutral history; returns {calls} or {text}. */
async function runBrain({ provider, system, messages, tools }) {
  if (provider === "grok") {
    if (!XAI_API_KEY) throw new Error("xai_not_configured");
    const oaMsgs = [{ role: "system", content: system }];
    for (const m of messages) {
      if (m.role === "user") oaMsgs.push({ role: "user", content: m.text || "" });
      else if (m.role === "tool")
        oaMsgs.push({ role: "tool", tool_call_id: m.id, content: JSON.stringify(m.result ?? {}) });
      else if (m.role === "assistant") {
        if (m.calls?.length)
          oaMsgs.push({
            role: "assistant",
            content: m.text || null,
            tool_calls: m.calls.map((c) => ({
              id: c.id,
              type: "function",
              function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
            })),
          });
        else oaMsgs.push({ role: "assistant", content: m.text || "" });
      }
    }
    const oaTools = (tools || []).map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: lowerSchema(t.parameters) },
    }));
    const r = await fetch("https://api.x.ai/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${XAI_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ model: BRAIN_GROK_MODEL, messages: oaMsgs, tools: oaTools.length ? oaTools : undefined }),
    });
    if (!r.ok) throw new Error(`grok ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const j = await r.json();
    const msg = j.choices?.[0]?.message ?? {};
    if (msg.tool_calls?.length) {
      return {
        calls: msg.tool_calls.map((tc) => ({
          id: tc.id,
          name: tc.function?.name,
          args: safeJson(tc.function?.arguments),
        })),
      };
    }
    return { text: msg.content || "" };
  }

  // default: Gemini flash-lite
  if (!genai) throw new Error("gemini_not_configured");
  const contents = [];
  for (const m of messages) {
    if (m.role === "user") contents.push({ role: "user", parts: [{ text: m.text || "" }] });
    else if (m.role === "tool")
      contents.push({ role: "user", parts: [{ functionResponse: { name: m.name, response: m.result ?? {} } }] });
    else if (m.role === "assistant") {
      if (m.calls?.length)
        contents.push({
          role: "model",
          // Gemini requires its thought_signature echoed back with the functionCall.
          parts: m.calls.map((c) => ({
            functionCall: { name: c.name, args: c.args ?? {} },
            ...(c.sig ? { thoughtSignature: c.sig } : {}),
          })),
        });
      else contents.push({ role: "model", parts: [{ text: m.text || "" }] });
    }
  }
  const res = await genai.models.generateContent({
    model: BRAIN_FLASH_MODEL,
    config: { systemInstruction: system, ...(tools?.length ? { tools: [{ functionDeclarations: tools }] } : {}) },
    contents,
  });
  const parts = res.candidates?.[0]?.content?.parts ?? [];
  const calls = parts.filter((p) => p.functionCall).map((p) => ({
    id: p.functionCall.id || ref("call"),
    name: p.functionCall.name,
    args: p.functionCall.args ?? {},
    sig: p.thoughtSignature, // echoed back on the next turn (Gemini requirement)
  }));
  if (calls.length) return { calls };
  return { text: res.text || parts.map((p) => p.text || "").join("") };
}
function safeJson(s) {
  try {
    return JSON.parse(s || "{}");
  } catch {
    return {};
  }
}
function ref(p) {
  return `${p}_${Math.random().toString(36).slice(2, 10)}`;
}

// SMTP (Office 365) — Dalit emails a team member when she takes a message for them.
const { SMTP_HOST, SMTP_PORT = "587", SMTP_USER, SMTP_PASS, SMTP_FROM } = process.env;
const mailer =
  SMTP_HOST && SMTP_USER && SMTP_PASS
    ? nodemailer.createTransport({
        host: SMTP_HOST,
        port: Number(SMTP_PORT),
        secure: Number(SMTP_PORT) === 465,
        requireTLS: true,
        auth: { user: SMTP_USER, pass: SMTP_PASS },
      })
    : null;

// Microsoft Graph (OAuth2 client-credentials) — the modern way to send mail from an
// Office 365 mailbox, unaffected by the tenant's basic-auth/SMTP blocks. Preferred
// over SMTP when an Azure app registration is configured.
const { AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_CLIENT_SECRET, GRAPH_SENDER } = process.env;
const graphConfigured = Boolean(AZURE_TENANT_ID && AZURE_CLIENT_ID && AZURE_CLIENT_SECRET);

// ElevenLabs — natural Hebrew TTS. The browser sends text, we speak it with the
// key held here, and stream the audio back. Key never reaches the browser.
const { ELEVENLABS_API_KEY, ELEVEN_MODEL = "eleven_flash_v2_5" } = process.env;
const elevenConfigured = Boolean(ELEVENLABS_API_KEY);

// Azure Neural TTS — native Hebrew voices (he-IL-HilaNeural / AvriNeural).
const { AZURE_SPEECH_KEY, AZURE_SPEECH_REGION } = process.env;
const azureConfigured = Boolean(AZURE_SPEECH_KEY && AZURE_SPEECH_REGION);
const xmlEscape = (s) =>
  String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// Fix Hebrew abbreviations that TTS mispronounces. "חו״ל" (abroad) is otherwise
// read like "חוֹל" (sand); shuruk niqqud makes it "חוּל". Handles gershayim and
// plain quotes, with or without a prefix letter (ל/ב/מ/ה/ו/ש/כ).
function normalizeHebrewTts(text) {
  return String(text).replace(/([לבמהושכ]?)חו["'״″]ל/g, "$1חוּל");
}
let graphTok = null; // { token, expMs }
async function graphToken() {
  if (graphTok && graphTok.expMs - 60_000 > Date.now()) return graphTok.token;
  const body = new URLSearchParams({
    client_id: AZURE_CLIENT_ID,
    client_secret: AZURE_CLIENT_SECRET,
    scope: "https://graph.microsoft.com/.default",
    grant_type: "client_credentials",
  });
  const r = await fetch(`https://login.microsoftonline.com/${AZURE_TENANT_ID}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`graph token ${r.status}: ${j.error_description || JSON.stringify(j).slice(0, 200)}`);
  graphTok = { token: j.access_token, expMs: Date.now() + (j.expires_in || 3600) * 1000 };
  return graphTok.token;
}
async function sendMailGraph(to, subject, html) {
  const token = await graphToken();
  const sender = GRAPH_SENDER || SMTP_FROM || SMTP_USER;
  const r = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(sender)}/sendMail`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      message: {
        subject,
        body: { contentType: "HTML", content: html },
        toRecipients: [{ emailAddress: { address: to } }],
      },
      saveToSentItems: true,
    }),
  });
  if (!r.ok) throw new Error(`graph sendMail ${r.status}: ${(await r.text()).slice(0, 300)}`);
}

// Escape user-supplied values before dropping them into the HTML email.
function esc(v) {
  return String(v ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Click-to-call from the notification email. The office PC runs a tiny local
// listener (dalit-call.ps1) at CALL_RELAY_BASE; it asks the PBX to ring the desk
// phone (CALL_RELAY_EXT) and connect it to the customer. The token, derived from
// MCP_AUTH_TOKEN, stops a random page on that PC from placing calls. Set
// CALL_RELAY=off to hide the button.
const CALL_RELAY_BASE = process.env.CALL_RELAY_BASE || "http://127.0.0.1:8790";
const CALL_RELAY_EXT = process.env.CALL_RELAY_EXT || "205";
function callToken() {
  const t = process.env.MCP_AUTH_TOKEN;
  return t ? crypto.createHmac("sha256", t).update("call").digest("hex").slice(0, 24) : null;
}
// The click-to-call URL for this caller, aimed at the recipient's desk phone, or ""
// when calling is off / the number is too short / no token.
function callHref(phone, recipientName) {
  const token = callToken();
  const digits = String(phone || "").replace(/\D/g, "").replace(/^972/, "0");
  if (!token || digits.length < 8 || String(process.env.CALL_RELAY ?? "on") === "off") return "";
  // Ring the recipient's own desk phone, and show the customer that person's direct
  // line (never the bare extension). Unknown recipient (office lead) → Rani's phone.
  const who = staffFor(recipientName);
  const ext = who?.ext || CALL_RELAY_EXT;
  const clid = who?.did || "0732721110";
  return `${CALL_RELAY_BASE}/call?ext=${encodeURIComponent(ext)}&clid=${encodeURIComponent(clid)}&to=${encodeURIComponent(digits)}&token=${token}`;
}
// Big primary call button under the details.
function callButtonHtml(href) {
  if (!href) return "";
  return `
        <tr>
          <td style="padding:20px 28px 2px;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" bgcolor="#16a34a" style="background:#16a34a;background:linear-gradient(135deg,#16a34a,#15803d);border-radius:12px;box-shadow:0 3px 8px rgba(21,128,61,.35);">
              <a href="${esc(href)}" style="display:block;color:#ffffff;text-decoration:none;font-size:16px;font-weight:700;padding:15px 24px;">📞&nbsp;&nbsp;התקשר עכשיו מהטלפון במשרד</a>
            </td></tr></table>
            <div style="margin-top:8px;text-align:center;color:#9ca3af;font-size:12px;">הטלפון שלך יצלצל, וכשתרים נחייג ללקוח אוטומטית.</div>
          </td>
        </tr>`;
}

// A clean, right-to-left HTML notification email in the Ophir Insurance style.
function agentEmailHtml({ agentName, callerName, callerPhone, reason, monitoringFor }) {
  const firstName = String(agentName || "").trim().split(/\s+/)[0] || "";
  const greeting = firstName ? `שלום ${esc(firstName)},` : "שלום,";
  const phone = String(callerPhone || "").trim();
  const telHref = phone.replace(/[^\d+]/g, "");
  const now = new Date().toLocaleString("he-IL", { timeZone: "Asia/Jerusalem", dateStyle: "long", timeStyle: "short" });
  const row = (label, value) => `
        <tr>
          <td style="padding:10px 0;border-bottom:1px solid #eef1f5;color:#6b7280;font-size:14px;white-space:nowrap;vertical-align:top;width:88px;">${label}</td>
          <td style="padding:10px 0;border-bottom:1px solid #eef1f5;color:#111827;font-size:15px;font-weight:600;">${value}</td>
        </tr>`;
  // Click-to-call: opens the office-PC listener, which tells the PBX to ring the
  // recipient's desk phone and connect it to this number. The token (derived from
  // MCP_AUTH_TOKEN) stops any random web page on that PC from placing calls.
  // The number itself is the dialer: clicking it rings the desk phone and connects
  // to the caller. If click-to-call is off, fall back to a plain tel: link.
  const href = callHref(callerPhone, agentName);
  const phoneCell = phone
    ? `<a href="${esc(href || `tel:${telHref}`)}" style="color:#1d4ed8;text-decoration:none;font-weight:700;direction:ltr;unicode-bidi:embed;display:inline-block;">${esc(phone)}</a>`
    : "—";
  const callBtn = callButtonHtml(href);
  return `<!DOCTYPE html>
<html dir="rtl" lang="he">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f3f4f6;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f6;padding:24px 12px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" dir="rtl" style="max-width:560px;background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.08);font-family:Arial,'Segoe UI',Helvetica,sans-serif;text-align:right;">
        <tr>
          <td bgcolor="${monitoringFor ? "#92400e" : "#1e3a8a"}" style="background-color:${monitoringFor ? "#92400e" : "#1e3a8a"};background:${monitoringFor ? "linear-gradient(135deg,#b45309,#d97706)" : "linear-gradient(135deg,#1e3a8a,#2563eb)"};padding:22px 28px;">
            <div style="color:#ffffff;font-size:19px;font-weight:700;">אופיר ביטוח</div>
            <div style="color:${monitoringFor ? "#fde68a" : "#bfdbfe"};font-size:13px;margin-top:2px;">${monitoringFor ? "עותק למעקב · הנציגה הקולית דלית" : "פנייה חדשה מדלית · הנציגה הקולית"}</div>
          </td>
        </tr>
        ${monitoringFor ? `<tr>
          <td style="padding:16px 28px 0;">
            <div style="background:#fffbeb;border:1px solid #fcd34d;border-radius:12px;padding:12px 16px;color:#92400e;font-size:14px;font-weight:600;line-height:1.6;">👁️ עותק למעקב — הפנייה נשלחה אל ${esc(monitoringFor)}. אין צורך לחזור ללקוח, זו הודעת מעקב עבורך בלבד.</div>
          </td>
        </tr>` : ""}
        <tr>
          <td style="padding:${monitoringFor ? "16px" : "28px"} 28px 8px;">
            <p style="margin:0 0 6px;color:#111827;font-size:16px;font-weight:600;">${greeting}</p>
            <p style="margin:0 0 20px;color:#4b5563;font-size:14px;line-height:1.6;">${monitoringFor ? `דלית העבירה פנייה אל ${esc(monitoringFor)}. הנה הפרטים למעקב שלך:` : "התקבלה עבורך בקשת חזרה בשיחה קולית עם דלית. להלן הפרטים:"}</p>
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">
              ${row("שם המתקשר", esc(callerName) || "—")}
              ${row("טלפון", phoneCell)}
              ${row("נושא", esc(reason) || "—")}
              ${row("התקבל", esc(now))}
            </table>
          </td>
        </tr>
        ${monitoringFor ? "" : callBtn}
        <tr>
          <td style="padding:8px 28px 26px;">
            <div style="background:${monitoringFor ? "#f9fafb" : "#eff6ff"};border-radius:12px;padding:14px 16px;color:${monitoringFor ? "#6b7280" : "#1e40af"};font-size:13px;line-height:1.6;">
              ${monitoringFor ? `📋 עותק זה נשלח אליך למעקב בלבד. ${esc(monitoringFor)} טיפל/ת בפנייה מול הלקוח.` : "💡 נא לחזור ללקוח בהקדם. הפנייה נרשמה אוטומטית במערכת."}
            </div>
          </td>
        </tr>
        <tr>
          <td style="padding:16px 28px;background:#f9fafb;border-top:1px solid #eef1f5;color:#9ca3af;font-size:12px;line-height:1.6;">
            הודעה זו נשלחה אוטומטית ממערכת המענה הקולי של אופיר ביטוח.
          </td>
        </tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

// Team email directory (server-side allowlist, so the browser can't email arbitrary
// addresses). Names match src/content/site.ts. The voice agent may pass Hebrew or
// the English labels of its transfer destinations ("Rani Ophir - operations").
// ext = the desk phone's extension on the office PBX (live busy/DND state, and the
// phone that rings on a click-to-call). did = the person's direct line, shown to the
// customer as the caller ID on a click-to-call callback (never the bare extension).
const STAFF = [
  { email: "eli@ophirins.co.il", ext: "207", did: "0732721100", aliases: ["אלי", "eli"] },
  { email: "hadar@ophirins.co.il", ext: "204", did: "0732721101", aliases: ["הדר", "hadar"] },
  { email: "rani@ophirins.co.il", ext: "205", did: "0732721110", aliases: ["רני", "rani"] },
  { email: "gilad@ophirins.co.il", aliases: ["גלעד", "כרמונה", "gilad", "carmona"] },
  // Noa is the front desk (ext 200). She replaced Shirel, who left - same seat, same
  // mailbox (ophir@), same desk line. "shirel"/"secretary" stay as resolving aliases.
  { email: "ophir@ophirins.co.il", ext: "200", did: "0732721111", aliases: ["נועה", "noa", "secretary", "מזכיר", "שיראל", "shirel"] },
  // Two Orits: only the full name matches, so a bare "Orit" falls back to the office.
  { email: "orit_o@ophirins.co.il", ext: "201", did: "0732721118", aliases: ["אורית אופיר", "orit ophir", "orit ofir"] },
  { email: "orit_c@ophirins.co.il", ext: "209", did: "0732721116", aliases: ["אורית כהן", "orit cohen"] },
  { email: "rona@ophirins.co.il", ext: "208", did: "0732721102", aliases: ["רונה", "rona"] },
  // Carmit handles car, home and business insurance (replaced Sigal and Maytal). She
  // works from another location, NOT the office PBX, so she has no extension - calls
  // are transferred straight to her (she shows as available during office hours).
  { email: "carmit@ophirins.co.il", did: "037538008", aliases: ["כרמית", "רביע", "carmit", "rabia"] },
];
// The STAFF entry a free-text name best matches, by earliest-appearing alias.
function staffFor(name) {
  const q = String(name || "").trim().toLowerCase();
  if (!q) return null;
  let best = null;
  for (const s of STAFF)
    for (const a of s.aliases) {
      const i = q.indexOf(a);
      // The alias that appears EARLIEST wins: "הדר גלעד" is Hadar, not Gilad Carmona.
      if (i >= 0 && (!best || i < best.i)) best = { i, s };
    }
  return best?.s ?? null;
}
function agentEmail(name) {
  return staffFor(name)?.email ?? null;
}

// Everything sensitive (the CRM host, the service account) lives in .env, which is
// gitignored — nothing here hardcodes it, so the public repo never leaks it.
if (!CRM_BASE_URL || !CRM_USERNAME || !CRM_PASSWORD) {
  console.error("[crm-proxy] Missing CRM_BASE_URL / CRM_USERNAME / CRM_PASSWORD. Copy .env.example to .env and fill them.");
  process.exit(1);
}
const SESSION_SECRET = CRM_SESSION_SECRET || crypto.randomBytes(32).toString("hex");
if (!CRM_SESSION_SECRET) {
  console.warn("[crm-proxy] CRM_SESSION_SECRET not set — using a random per-boot secret (sessions won't survive restart).");
}
const SESSION_TTL_MS = 10 * 60_000; // a verified customer session lasts 10 minutes

// ── CRM service auth (cached, refreshed on demand) ───────────────────────────
let crmToken = null; // { token, expMs }

async function crmLogin() {
  const res = await fetch(`${CRM_BASE_URL}/api/Auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: CRM_USERNAME, password: CRM_PASSWORD }),
  });
  if (!res.ok) throw new Error(`CRM login failed: ${res.status}`);
  const j = await res.json();
  if (!j?.accessToken) throw new Error("CRM login: no accessToken in response");
  const expMs = j.expiresAt ? Date.parse(j.expiresAt) : Date.now() + 30 * 60_000;
  crmToken = { token: j.accessToken, expMs };
  return crmToken.token;
}

async function crmAuthHeader() {
  if (!crmToken || crmToken.expMs - 60_000 < Date.now()) await crmLogin();
  return `Bearer ${crmToken.token}`;
}

/** Call the CRM, retrying once through a fresh login on 401. */
async function crmFetch(path, init = {}, retry = true) {
  const auth = await crmAuthHeader();
  const res = await fetch(`${CRM_BASE_URL}${path}`, {
    ...init,
    headers: { authorization: auth, accept: "application/json", ...(init.headers || {}) },
  });
  if (res.status === 401 && retry) {
    crmToken = null;
    return crmFetch(path, init, false);
  }
  return res;
}

// ── Returning-customer discount for quotes ────────────────────────────────────
// The discount is in the agentName of the customer's latest policy ("אופיר
// מיוחד 20%" → 20% off the whole price). No SMS for this: instead the number
// the caller is calling from must match the phone on file for that ID, so
// reading out someone else's ID reveals nothing about their policies.
async function customerDiscount(personId, callerPhone) {
  if (!personId) return null;
  let person = null, pid = null;
  for (const id of idCandidates(personId)) {
    const r = await crmFetch(`/api/Policy/GetByPersonId?personId=${encodeURIComponent(id)}`);
    if (!r.ok) continue;
    const rec = await r.json().catch(() => null);
    const p = Array.isArray(rec) ? rec[0] : rec;
    if (p?.personId) { person = p; pid = id; break; }
  }
  if (!person) return { status: "not_found" };
  const last9 = (x) => String(x ?? "").replace(/\D/g, "").slice(-9);
  const onFile = ["mobile", "phone"].map((k) => last9(person[k])).filter((x) => x.length === 9);
  if (!callerPhone || !onFile.includes(last9(callerPhone))) return { status: "phone_mismatch" };
  const r = await crmFetch(`/api/Policy/GetById?id=${encodeURIComponent(pid)}`);
  const list = r.ok ? await r.json().catch(() => []) : [];
  const latest = (Array.isArray(list) ? list : [list]).filter(Boolean)
    .sort((a, b) => String(pick(b, ["issueDate"]) ?? "").localeCompare(String(pick(a, ["issueDate"]) ?? "")))[0];
  const name = String(latest ? pick(latest, ["agentName"]) ?? "" : "");
  const m = name.match(/אופיר מיוחד\s*(\d{1,2})/);
  const pct = m ? Number(m[1]) : 0;
  return pct > 0 && pct <= 50 ? { status: "discount", pct } : { status: "no_discount" };
}

// ── Israeli ID normalization ─────────────────────────────────────────────────
// Callers (and the voice model) say IDs with extra or missing leading zeros, and
// the CRM holds stray duplicates keyed by those variants — "0051208775" is an old
// phoneless copy of "051208775". Try the canonical 9-digit form first, then the
// spellings as given, and remember which record got the OTP so verify uses it too.
// The zero-padded form is only tried when it passes the ID check digit: padding
// a short or misheard number ("12345" → 000012345) can land on a stranger's real
// record and text them. The number as given is always tried (e.g. passports).
function validIsraeliId(id) {
  return /^\d{9}$/.test(id) &&
    [...id].reduce((s, ch, i) => { let d = +ch * ((i % 2) + 1); if (d > 9) d -= 9; return s + d; }, 0) % 10 === 0;
}
function idCandidates(id) {
  const raw = String(id ?? "").trim().replace(/[\s-]/g, "");
  if (!/^\d+$/.test(raw)) return [raw]; // passport or other — as given
  const core = raw.replace(/^0+/, "") || "0";
  const padded = core.length <= 9 ? core.padStart(9, "0") : null;
  return [...new Set([...(padded && validIsraeliId(padded) ? [padded] : []), raw])];
}
const OTP_PERSON_TTL_MS = 15 * 60_000;
const otpPerson = new Map(); // canonical id → { personId, at }
function otpPersonFor(id) {
  const c = idCandidates(id)[0];
  const hit = otpPerson.get(c);
  return hit && Date.now() - hit.at < OTP_PERSON_TTL_MS ? hit.personId : c;
}

// ── our short-lived customer session token (HMAC, scoped to one personId) ─────
function signSession(personId) {
  const payload = Buffer.from(JSON.stringify({ personId, exp: Date.now() + SESSION_TTL_MS })).toString("base64url");
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function verifySession(token) {
  if (!token || !token.includes(".")) return null;
  const [payload, sig] = token.split(".");
  const expected = crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("base64url");
  // timingSafeEqual throws on unequal lengths — a forged token must just fail.
  if (!sig || sig.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (!data.personId || data.exp < Date.now()) return null;
    return data;
  } catch {
    return null;
  }
}

// ── lookup sanitization ──────────────────────────────────────────────────────
// GetByPersonId returns the PERSON (identity) with their policies nested under
// `riders`. We read back the person's name to confirm identity, plus a slim view
// of each policy — never the raw record.
const pick = (o, keys) => {
  for (const k of keys) {
    const hit = Object.keys(o).find((kk) => kk.toLowerCase() === k.toLowerCase());
    if (hit != null && o[hit] != null && o[hit] !== "") return o[hit];
  }
  return null;
};

/** Last 4 digits, for a spoken hint like "…4244" — never the full number. */
function maskPhone(p) {
  const d = String(p).replace(/\D/g, "");
  return d.length >= 4 ? d.slice(-4) : "";
}

/** Normalize a stored phone to a plain local IL mobile (05XXXXXXXX). */
function normalizePhone(p) {
  let d = String(p).replace(/\D/g, "");
  if (d.startsWith("972")) d = "0" + d.slice(3);
  if (d.length === 9 && d.startsWith("5")) d = "0" + d; // "52…" → "052…"
  return d;
}

// ── agent availability (manual for now; swap for real PBX presence later) ─────
// Shared across all clients: the admin sets it, Dalit reads it. Persisted to a file
// so it survives restarts. Values: "available" | "busy" | "away".
const STATUS_FILE = new URL("./agent-status.json", import.meta.url);
function loadStatuses() {
  try {
    return JSON.parse(fs.readFileSync(STATUS_FILE, "utf8"));
  } catch {
    return {};
  }
}
function saveStatuses(s) {
  try {
    fs.writeFileSync(STATUS_FILE, JSON.stringify(s, null, 2));
  } catch {
    /* ignore */
  }
}
const VALID_STATUS = new Set(["available", "busy", "away"]);
/** Best-match an agent name to a stored key (fuzzy: first name / contains). */
function statusFor(name) {
  const s = loadStatuses();
  const q = String(name || "").trim();
  if (!q) return "available";
  const keys = Object.keys(s);
  const hit =
    keys.find((k) => k === q) ??
    keys.find((k) => k.includes(q) || q.includes(k.split(" ")[0])) ??
    null;
  return hit ? s[hit] : "available"; // default available when unset/unknown
}

// ── Live presence from the staff's desk phones (Yealink "Action URL") ────────
// Each phone calls /api/agents/presence on call start/end and DND on/off, so
// Dalit knows someone is on a call before transferring. The phone can't send
// headers, so the URL carries a key derived from MCP_AUTH_TOKEN. A "busy" that
// is never cleared (a missed hang-up event) expires after 3 hours.
const PRESENCE_FILE = new URL("./presence.json", import.meta.url);
const PRESENCE_BUSY_MAX_MS = 3 * 60 * 60_000;
// The office-PC poller refreshes every ~2s, so a presence push older than this means
// the poller stopped reporting for that person. Stale data must NOT pin anyone busy or
// away (a stale "dnd" once kept the whole team away for a day) - treat it as unknown.
const PRESENCE_STALE_MS = 30 * 60_000;
const presenceKey = MCP_AUTH_TOKEN_FOR_PRESENCE();
function MCP_AUTH_TOKEN_FOR_PRESENCE() {
  const t = process.env.MCP_AUTH_TOKEN;
  return t ? crypto.createHmac("sha256", t).update("presence").digest("hex").slice(0, 24) : null;
}
const presenceLog = [];
let presence = (() => { try { return JSON.parse(fs.readFileSync(PRESENCE_FILE, "utf8")); } catch { return {}; } })();
function setPresence(email, state) {
  presence[email] = { state, at: Date.now() };
  try { fs.writeFileSync(PRESENCE_FILE, JSON.stringify(presence)); } catch { /* ignore */ }
}
/** "busy" (on a call), "away" (DND) or null when the phone hasn't reported. */
function presenceFor(name) {
  const email = agentEmail(name);
  const p = email && presence[email];
  if (!p) return null;
  if (Date.now() - p.at > PRESENCE_STALE_MS) return null; // poller stopped reporting -> unknown, don't pin
  if (p.state === "busy") return Date.now() - p.at < PRESENCE_BUSY_MAX_MS ? "busy" : null;
  if (p.state === "dnd") return "away";
  return null;
}

// ── Transfer loop guard ──────────────────────────────────────────────────────
// An unanswered transfer rings for 20s and the PBX hands the caller back to a NEW
// Dalit session, which would try to transfer again (a customer heard "checking if
// Rani is available" three times). We remember who each caller was transferred to,
// so we never send them back to the SAME person, and we cap the whole team chase.
const transferAttempts = new Map(); // last 8 digits of the caller's phone → [{ email, at }]
// Short: this only exists to catch a call that was just transferred, rang unanswered,
// and the PBX handed straight back to Dalit (seconds). A fresh call a few minutes later
// is a NEW inquiry and must get a REAL availability check, not an instant "already tried".
const TRANSFER_WINDOW_MS = 3 * 60_000;
function callerKey(callerPhone) {
  // 8 digits match both 03-7130143 and +972-3-7130143 (a landline has one fewer digit).
  const p = String(callerPhone ?? "").replace(/\D/g, "").slice(-8);
  return p.length >= 8 ? p : null;
}
// Validate/normalise an Israeli number. A dictated number is easy to mis-hear, so a
// mobile (05...) must be exactly 10 digits; a landline/VoIP (0...) is 9 or 10. Returns
// { ok, phone } - phone is the clean 0-prefixed form.
function israeliPhone(raw) {
  let d = String(raw ?? "").replace(/\D/g, "");
  if (d.startsWith("972")) d = "0" + d.slice(3);
  if (/^05/.test(d)) return { ok: d.length === 10, phone: d };
  if (/^0/.test(d)) return { ok: d.length === 9 || d.length === 10, phone: d };
  return { ok: false, phone: d };
}
const BAD_PHONE_MSG = "The phone number looks incomplete or invalid - a mobile must be 10 digits (05X-XXX-XXXX). Do NOT send. Read the number back to the caller, ask them to say the WHOLE number again slowly, and only send after they confirm it is correct.";
function recentAttempts(callerPhone) {
  const k = callerKey(callerPhone);
  if (!k) return [];
  const now = Date.now();
  const past = (transferAttempts.get(k) ?? []).filter((t) => now - t.at < TRANSFER_WINDOW_MS);
  transferAttempts.set(k, past);
  return past;
}
function agentKey(name) {
  return agentEmail(name) ?? String(name ?? "").trim().toLowerCase();
}
/** This caller was already transferred to this person in the last few minutes. */
function triedRecently(callerPhone, name) {
  return recentAttempts(callerPhone).some((t) => t.target === agentKey(name));
}
/** How many DISTINCT people this caller was transferred to lately (cap the chase). */
function distinctTries(callerPhone) {
  return new Set(recentAttempts(callerPhone).map((t) => t.target)).size;
}
// Records BOTH who the caller asked for and who actually rang, so a later call about a
// DIFFERENT topic is not mistaken for the same one coming back.
function recordTransfer(callerPhone, requestedName, targetName) {
  const k = callerKey(callerPhone);
  if (!k) return;
  const past = recentAttempts(callerPhone);
  past.push({ req: agentKey(requestedName), target: agentKey(targetName), at: Date.now() });
  transferAttempts.set(k, past);
}
// Everyone involved in this caller's recent attempts (asked-for + rang), so we can tell
// whether a new request is "the same one coming back" and who to email/name.
function involvedEmails(callerPhone) {
  const s = new Set();
  for (const t of recentAttempts(callerPhone)) { if (t.req) s.add(t.req); if (t.target) s.add(t.target); }
  return s;
}
function involvedList(callerPhone) {
  const out = [];
  for (const e of involvedEmails(callerPhone)) out.push({ email: e, he: AGENT_HE[e] || e, label: AGENT_LABEL[e] || e });
  return out;
}

// ── Live state straight from the office PBX (b-smart / MiRTA read-only API) ──
// One extensions list gives every desk phone's state (st_state) and PBX-side DND.
// Cached for a few seconds so back-to-back checks don't hammer the PBX.
const PBX_BUSY = new Set(["INUSE", "BUSY", "RINGINUSE", "ONHOLD"]);
let pbxCache = { at: 0, byExt: null, failedAt: 0 };
async function pbxExtensions() {
  const { BSMART_API_URL, BSMART_API_KEY } = process.env;
  if (!BSMART_API_URL || !BSMART_API_KEY) return null;
  if (pbxCache.byExt && Date.now() - pbxCache.at < 3000) return pbxCache.byExt;
  // After a failure (e.g. the PBX firewall drops us) don't make Dalit wait on every check.
  if (Date.now() - pbxCache.failedAt < 60_000) return null;
  try {
    return await pbxFetchExtensions(BSMART_API_URL, BSMART_API_KEY);
  } catch (err) {
    pbxCache.failedAt = Date.now();
    throw err;
  }
}
async function pbxFetchExtensions(BSMART_API_URL, BSMART_API_KEY) {
  const u = new URL(BSMART_API_URL);
  for (const [k, v] of Object.entries({ key: BSMART_API_KEY, tenant: process.env.BSMART_TENANT || "1303", format: "json", reqtype: "INFO", info: "extensions" }))
    u.searchParams.set(k, v);
  const r = await fetch(u, { signal: AbortSignal.timeout(1500) });
  const list = await r.json();
  if (!Array.isArray(list)) throw new Error("unexpected PBX reply");
  pbxCache = { at: Date.now(), failedAt: 0, byExt: Object.fromEntries(list.map((e) => [String(e.ex_number), e])) };
  return pbxCache.byExt;
}
/** "busy" | "away" | "available" from the PBX, or null when unknown (no extension / API down). */
async function pbxPresenceFor(name) {
  const email = agentEmail(name);
  const ext = STAFF.find((s) => s.email === email)?.ext;
  if (!ext) return null;
  const e = (await pbxExtensions().catch((err) => (console.warn("[pbx]", err.message), null)))?.[ext];
  if (!e) return null;
  if (e.ex_dnd && e.ex_dnd !== "no") return "away";
  const st = String(e.st_state ?? "").toUpperCase();
  if (PBX_BUSY.has(st)) return "busy";
  // This tenant's PBX reports UNAVAILABLE/INVALID for EVERY extension, even during
  // work hours when people are at their desks (device-state hints are not published
  // for these extensions). So it means "unknown", NOT "phone offline" - treating it
  // as away once made the whole team look unavailable and Dalit took a message for
  // everyone. Only a positive INUSE/BUSY (on a call) or PBX-side DND is a real signal.
  if (st === "UNAVAILABLE" || st === "INVALID") return null;
  return "available";
}

// One person's live status, assuming the office is open: "available" | "busy" | "away".
// The PBX (on a call) wins; the desk-phone relay adds phone-side DND; then the manual toggle.
async function liveStatusOf(name) {
  if (onVacation(agentEmail(name))) return "away"; // on vacation -> never routed to
  const pbx = await pbxPresenceFor(name);
  const phone = presenceFor(name);
  const live = pbx === "busy" || pbx === "away" ? pbx : phone === "away" ? "away" : pbx ? null : phone;
  if (live) return live;
  const r = await mcpInternal(`/api/agents/status?agent=${encodeURIComponent(name ?? "")}`);
  return r.status ?? "available";
}

// Default escalation (Rani's rule): a caller who did NOT name a specific employee is
// routed to Rani; if Rani is not free, connect them to Noa (front desk, ext 200 -
// replaced Shirel). Only these two - a generic request never spreads to the rest.
const DEFAULT_PRIMARY = "rani@ophirins.co.il";
const DEFAULT_FALLBACK = ["נועה"];
// For an URGENT caller ("I need someone now") we skip the questions and connect them
// to the FIRST free person anywhere, in this priority order.
const URGENT_CHAIN = ["רני", "נועה", "אלי", "הדר", "רונה", "אורית אופיר", "אורית כהן", "כרמית"];
function isUrgentRequest(name) {
  return /anyone|urgent|דחוף/i.test(String(name || "")) && !agentEmail(name);
}
// Rani and Eli want a monitoring copy of EVERY message Dalit sends, for oversight.
const MONITORS = ["Rani Ophir", "Eli Ophir"];
async function sendMonitorCopies(recipientEmails, msg, forDisplay) {
  for (const mon of MONITORS) {
    const e = agentEmail(mon);
    if (!e || recipientEmails.has(e)) continue; // already a direct recipient - skip
    await mcpInternal("/api/notify/agent", { method: "POST", body: { agent_name: mon, caller_name: msg.caller_name, caller_phone: msg.caller_phone, reason: msg.reason, monitoring_for: forDisplay } }).catch(() => {});
  }
}
// Gilad is mostly out of the office and has no desk phone: never route a caller to him.
// A request for Gilad becomes the default request (Rani, then Noa).
function routedAgent(name) {
  return agentEmail(name) === "gilad@ophirins.co.il" ? "Rani Ophir" : name;
}
// The English name each transfer destination is labelled with in the xAI console, so
// transfer_to matches a real transfer_call destination. (ophir@ keeps the label
// "Shirel" to match the existing console destination, which dials ext 200 - now Noa's
// seat. It is an internal routing key only; the caller hears the Hebrew name below.)
const AGENT_LABEL = {
  "rani@ophirins.co.il": "Rani Ophir", "eli@ophirins.co.il": "Eli Ophir",
  "hadar@ophirins.co.il": "Hadar Gilad", "gilad@ophirins.co.il": "Gilad Carmona",
  "ophir@ophirins.co.il": "Shirel", "orit_o@ophirins.co.il": "Orit Ophir",
  "orit_c@ophirins.co.il": "Orit Cohen", "rona@ophirins.co.il": "Rona",
  "carmit@ophirins.co.il": "Carmit",
};
function canonicalName(name) {
  return AGENT_LABEL[agentEmail(name)] ?? String(name || "").trim();
}
// Hebrew first name Dalit says out loud. ophir@ (front desk, ext 200) is now נועה.
const AGENT_HE = {
  "rani@ophirins.co.il": "רני", "eli@ophirins.co.il": "אלי", "hadar@ophirins.co.il": "הדר",
  "gilad@ophirins.co.il": "גלעד", "ophir@ophirins.co.il": "נועה", "orit_o@ophirins.co.il": "אורית אופיר",
  "orit_c@ophirins.co.il": "אורית כהן", "rona@ophirins.co.il": "רונה", "carmit@ophirins.co.il": "כרמית",
};
function sayName(name) {
  return AGENT_HE[agentEmail(name)] ?? String(name || "").trim();
}
// The model often fires the availability check twice in a row. Cache the decision per
// caller for a short window so both calls get the SAME answer (and we don't advance the
// escalation on a duplicate, which once connected the caller to two people at once).
const decisionCache = new Map(); // callerKey -> { decision, at }
function cachedDecision(callerPhone) {
  const k = callerKey(callerPhone);
  const c = k && decisionCache.get(k);
  // Short: covers a rapid duplicate check (a few seconds apart), but NOT a bounced
  // call coming back after the ~20s ring, which must be recomputed (skip who failed).
  return c && Date.now() - c.at < 12_000 ? c.decision : null;
}
function cacheDecision(callerPhone, decision) {
  const k = callerKey(callerPhone);
  if (k) decisionCache.set(k, { decision, at: Date.now() });
}
// Escalate only for the default (unnamed) request, which comes in as Rani.
function isDefaultRequest(name) {
  return agentEmail(name) === DEFAULT_PRIMARY;
}
// The person to actually connect this caller to now, or null to take a message.
// Skips anyone this caller was just bounced from, and caps the chase.
async function pickTransferTarget(primaryName, callerPhone) {
  const primaryStatus = await liveStatusOf(primaryName);
  const capReached = distinctTries(callerPhone) >= 2;
  const usable = async (name) => !triedRecently(callerPhone, name) && (await liveStatusOf(name)) === "available";
  if (!capReached && (await usable(primaryName))) return { target: canonicalName(primaryName), primaryStatus };
  // Only a generic request (Rani) falls back - to Noa, nobody else.
  if (!capReached && isDefaultRequest(primaryName)) {
    for (const cand of DEFAULT_FALLBACK) {
      if (agentKey(cand) === agentKey(primaryName)) continue;
      if (await usable(cand)) return { target: canonicalName(cand), primaryStatus, escalated: true };
    }
  }
  return { target: null, primaryStatus };
}

function isActive(endDate) {
  const t = Date.parse(endDate);
  return Number.isNaN(t) ? null : t >= Date.now();
}

/** Build a person's display name from whatever fields the CRM returns. */
function personName(c) {
  const full = pick(c, ["clientName", "fullName", "name", "customerName", "displayName"]);
  if (full) return String(full).trim();
  const first = pick(c, ["firstName", "privateName", "hebFirstName", "givenName", "first_name"]);
  const last = pick(c, ["lastName", "familyName", "hebLastName", "surname", "last_name"]);
  const combined = [first, last].filter(Boolean).join(" ").trim();
  return combined || null;
}

function sanitizeLookup(raw) {
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const customerName = list[0] ? pick(list[0], ["clientName"]) : null;
  // A policy that was changed has one row per version under the same policy
  // number: policyDoc 0 is the original, 1..n the amendments. Each row holds the
  // policy's full state after that change, and `total` is what that change cost
  // (0, or negative for a refund). Collapse each number to its latest version,
  // with the premium summed over all versions — otherwise one policy that was
  // moved to new dates / a new destination reads as several policies.
  const byNumber = new Map();
  for (const p of list) {
    const num = pick(p, ["fullPolicyID"]) ?? `idx:${pick(p, ["policyIndex"])}`;
    if (!byNumber.has(num)) byNumber.set(num, []);
    byNumber.get(num).push(p);
  }
  const ver = (p) => Number(pick(p, ["policyDoc"]) ?? 0);
  const policies = [...byNumber.values()].map((rows) => {
    rows.sort((a, b) => ver(a) - ver(b) || Number(pick(a, ["policyIndex"])) - Number(pick(b, ["policyIndex"])));
    const p = rows[rows.length - 1];
    const endDate = pick(p, ["endDate"]);
    const premium = rows.reduce((s, r) => s + (Number(pick(r, ["total"])) || 0), 0);
    return {
      policyNumber: pick(p, ["fullPolicyID", "policyDoc"]),
      policyIndex: pick(p, ["policyIndex"]),
      insuranceType: pick(p, ["areaName"]),
      startDate: pick(p, ["startDate"]),
      endDate,
      premium: Math.round(premium * 100) / 100,
      agentName: pick(p, ["agentName"]),
      active: isActive(endDate),
      ...(rows.length > 1 ? { amendments: rows.length - 1, lastChanged: pick(p, ["issueDate"]) } : {}),
    };
  });
  return { customerName, count: policies.length, policies };
}

// ── http plumbing ────────────────────────────────────────────────────────────
function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": CRM_ALLOW_ORIGIN,
    "access-control-allow-headers": "authorization, content-type",
    "access-control-allow-methods": "GET, POST, OPTIONS",
  });
  res.end(data);
}

// ── static SPA hosting ───────────────────────────────────────────────────────
// In production ONE service serves both the API and the built site (dist/), so
// the browser talks to a single HTTPS origin and /api/* is same-origin. In dev
// this folder doesn't exist and Vite serves the SPA instead — we just 404.
const DIST_DIR = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "../dist");
const hasDist = fs.existsSync(path.join(DIST_DIR, "index.html"));
const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp", ".ico": "image/x-icon", ".woff": "font/woff",
  ".woff2": "font/woff2", ".ttf": "font/ttf", ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8", ".webmanifest": "application/manifest+json",
};
function serveStatic(res, pathname) {
  // Map the URL to a file inside dist/, blocking path traversal.
  const rel = decodeURIComponent(pathname).replace(/^\/+/, "");
  let filePath = path.resolve(DIST_DIR, rel);
  const isAsset = filePath.startsWith(DIST_DIR) && rel !== "" && fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  // Anything that isn't a real file is an SPA route → serve index.html.
  if (!isAsset) filePath = path.join(DIST_DIR, "index.html");
  const ext = path.extname(filePath).toLowerCase();
  const body = fs.readFileSync(filePath);
  res.writeHead(200, {
    "content-type": MIME[ext] || "application/octet-stream",
    // Fingerprinted assets can cache hard; index.html must always revalidate.
    "cache-control": isAsset && /\/assets\//.test(filePath) ? "public, max-age=31536000, immutable" : "no-cache",
  });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve) => {
    let buf = "";
    req.on("data", (c) => (buf += c));
    req.on("end", () => {
      try {
        resolve(buf ? JSON.parse(buf) : {});
      } catch {
        resolve({});
      }
    });
  });
}

// ── MCP server ───────────────────────────────────────────────────────────────
// Exposes the CRM as MCP tools so an xAI Voice Agent (Custom MCP server) can check
// policies, take messages, etc. Each tool just calls our own HTTP endpoints, so
// all the tested logic (OTP session, sanitization, email) is reused as-is.
const { MCP_AUTH_TOKEN } = process.env;
const mcpConfigured = Boolean(MCP_AUTH_TOKEN);

async function mcpInternal(pathname, { method = "GET", body, session } = {}) {
  const headers = { "content-type": "application/json" };
  if (session) headers.authorization = `Bearer ${session}`;
  const r = await fetch(`http://127.0.0.1:${LISTEN_PORT}${pathname}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, ...j };
}

// xAI exposes these to the voice model only through a search step
// (search_connected_tools), and the model searches in ENGLISH — so each
// description leads with English keywords, or the search misses (it returned
// verify but not send, costing a second search round-trip).
const MCP_TOOLS = [
  // Renamed from send_policy_otp / save_lead: under those names xAI's tool search
  // never returned them (every other tool was found). Old names still work below.
  { name: "start_policy_check", description: "STEP 1 of policy check / policy lookup: send SMS OTP verification code to the customer, identified by Israeli ID number (teudat zehut). Ask the caller for their ID number — NOT a phone number; the code goes to the phone on file. שולח קוד אימות ב-SMS לפי תעודת זהות.",
    inputSchema: { type: "object", properties: { person_id: { type: "string", description: "Israeli ID number / מספר תעודת הזהות" } }, required: ["person_id"] } },
  { name: "verify_policy_otp", description: "STEP 2 of policy check: verify the SMS OTP code the caller reads out. On success returns EVERYTHING — customer name, policies, and for active/latest policies their coverages (riders) and insured members. No other tool needed after this. מאמת את קוד ה-SMS ומחזיר את כל פרטי הפוליסה.",
    inputSchema: { type: "object", properties: { person_id: { type: "string" }, code: { type: "string", description: "הקוד בן 4-6 ספרות" } }, required: ["person_id", "code"] } },
  { name: "get_my_policy", description: "Re-fetch the verified customer's policies with coverages and members (rarely needed — verify_policy_otp already returns everything). Requires session. מחזיר שוב את פוליסות הלקוח המאומת.",
    inputSchema: { type: "object", properties: { session: { type: "string" } }, required: ["session"] } },
  { name: "get_policy_coverage", description: "Coverages / riders of an OLDER policy that came without details. Requires session and policy_index. כיסויים של פוליסה ישנה.",
    inputSchema: { type: "object", properties: { session: { type: "string" }, policy_index: { type: "string" } }, required: ["session", "policy_index"] } },
  { name: "get_policy_members", description: "Insured member names on an OLDER policy that came without details. Requires session and policy_index. שמות המבוטחים בפוליסה ישנה.",
    inputSchema: { type: "object", properties: { session: { type: "string" }, policy_index: { type: "string" } }, required: ["session", "policy_index"] } },
  { name: "leave_message_for_office", description: "Save a lead / leave a message for the office (emails the office): price quote request, or car/home/business insurance inquiry, or any callback request outside business hours. רושם פנייה של לקוח.",
    inputSchema: { type: "object", properties: { full_name: { type: "string" }, phone: { type: "string" }, topic: { type: "string" } }, required: ["full_name", "phone"] } },
  { name: "travel_price_quote", description: "Price quote STEP 1: start a travel insurance price quote (how much does it cost, premium, Harel 2026 tariff). Give destination, trip dates or days, and each traveler's age (and gender if known). Returns a trip summary to confirm with the caller, a quote_id, and the FIRST Harel health question to ask. The price comes only after all health answers are sent with travel_quote_answer. מתחיל הצעת מחיר לביטוח נסיעות.",
    inputSchema: { type: "object", properties: {
      destination: { type: "string", description: "Country or region in HEBREW as the caller said it, e.g. איטליה, תאילנד, ארצות הברית" },
      days: { type: "number", description: "Trip length in days, counting departure and return days. Or give start_date and end_date." },
      start_date: { type: "string", description: "YYYY-MM-DD, exactly as the caller said" },
      end_date: { type: "string", description: "YYYY-MM-DD" },
      travelers: { type: "array", description: "One entry per traveler", items: { type: "object", properties: {
        age: { type: "number" },
        gender: { type: "string", description: "male / female, if known (the pregnancy question is skipped for men)" },
        extensions: { type: "array", items: { type: "string" }, description: "Extensions only for this traveler (same names as below)" },
      }, required: ["age"] } },
      extensions: { type: "array", items: { type: "string" }, description: "Extensions for all travelers: baggage, cancellation_5000 (BASIC trip cancellation/curtailment, up to $5,000 — offer this one first), cancellation_10000 (EXTENDED, up to $10,000 — only if the caller asks to extend), extreme_sports, winter_sports, professional_sports, laptop, phone, rental_car, rental_car_6000, bicycle_2500, bicycle_4500, bicycle_6000, personal_accident. (pre_existing and pregnancy are added automatically from the health answers.)" },
      driver_age: { type: "number", description: "Age of the rental-car driver, if a rental car extension is chosen" },
      remove_search_rescue: { type: "boolean", description: "True only if the caller asks to drop search & rescue ($0.20/day)" },
      person_id: { type: "string", description: "The caller's Israeli ID number, if they are an existing customer (to check their customer discount). No SMS needed." },
      caller_phone: { type: "string", description: "The number the caller is calling from, exactly as you see it in your context (needed to confirm the discount). Omit if you cannot see it." },
    }, required: ["destination", "travelers"] } },
  { name: "travel_quote_answer", description: "Price quote STEP 2: send the caller's answer to the current Harel health question (answer health question, next question). Returns the next question to ask, or — after the last one — the final price. מעביר תשובה לשאלת הבריאות הנוכחית.",
    inputSchema: { type: "object", properties: {
      quote_id: { type: "string" },
      question_id: { type: "string", description: "The question_id of the question you just asked" },
      answers: { description: "The caller's answer: true (yes) / false (no) for all travelers, or a list of true/false per traveler in trip order", oneOf: [{ type: "boolean" }, { type: "array", items: { type: "boolean" } }] },
      pregnancy_week: { type: "number", description: "Only for the pregnancy question when the answer is yes" },
      high_risk_pregnancy: { type: "boolean", description: "Only for the pregnancy question when the answer is yes" },
    }, required: ["quote_id", "question_id", "answers"] } },
  { name: "check_agent_status", description: "BEFORE ANY TRANSFER: check whether the office is open now (business hours, Friday/Saturday, Jewish holidays) and whether a staff member / employee is available to take a call. Returns office_open, office_status, next_business_day and the staff status (available / busy / away / office_closed). Transfer only when office_open is true and status is available. בודק אם המשרד פתוח ואם העובד זמין.",
    inputSchema: { type: "object", properties: { agent_name: { type: "string" }, caller_phone: { type: "string", description: "The caller's phone number (caller ID), so a transfer that was not answered is not retried in a loop." } }, required: ["agent_name"] } },
  { name: "contact_agent", description: "Send a callback request / message by email to a specific staff member when they are unavailable, with the caller's name, phone and reason. שולח לעובד בקשת חזרה.",
    inputSchema: { type: "object", properties: { agent_name: { type: "string" }, caller_name: { type: "string" }, caller_phone: { type: "string" }, reason: { type: "string" } }, required: ["agent_name", "caller_name", "caller_phone"] } },
];

// Every tool call makes the voice model stop, wait and think again (~1s each on
// xAI's side), so the policy flow returns everything in ONE result: the most
// relevant policies (active first, then latest) with their coverages and insured
// names, plus a short list of older ones. The heavy GetById runs once (members
// come from its rows) and the result stays small — the model reads all of it.
// The CRM's per-policy riders call is slow (~0.5s each, and it serializes), so the
// bundle is PREFETCHED the moment the OTP SMS goes out — built while the caller
// reads the code aloud. It stays server-side and is only handed out after the OTP
// verifies (policyBundle checks the session first).
const BUNDLE_DETAILED = 3;
const BUNDLE_OLDER = 10;
const BUNDLE_TTL_MS = 2 * 60_000;
const bundleCache = new Map(); // personId → { at, promise }
const day = (s) => (s ? String(s).slice(0, 10) : s);

function prefetchBundle(personId) {
  const id = String(personId);
  for (const [k, v] of bundleCache) if (Date.now() - v.at >= BUNDLE_TTL_MS) bundleCache.delete(k);
  const hit = bundleCache.get(id);
  if (hit && Date.now() - hit.at < BUNDLE_TTL_MS) return hit.promise;
  const promise = buildBundle(id).catch(() => null);
  bundleCache.set(id, { at: Date.now(), promise });
  promise.then((b) => { if (!b) bundleCache.delete(id); });
  return promise;
}

async function policyBundle(token) {
  const session = verifySession(token);
  if (!session) return null;
  return prefetchBundle(session.personId);
}

async function buildBundle(me) {
  const r = await crmFetch(`/api/Policy/GetById?id=${encodeURIComponent(me)}`);
  if (!r.ok) return null;
  const raw = await r.json().catch(() => null);
  const rawList = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const { customerName, policies } = sanitizeLookup(rawList);
  const endT = (x) => Date.parse(x.endDate) || 0;
  const ranked = [...policies].sort((x, y) => (y.active === true) - (x.active === true) || endT(y) - endT(x));
  const detailed = await Promise.all(
    ranked.slice(0, BUNDLE_DETAILED).map(async (pol) => {
      const row = rawList.find((p) => String(pick(p, ["policyIndex"])) === String(pol.policyIndex));
      const customers = Array.isArray(row?.customers) ? row.customers : [];
      // Security: only list the insured when the caller is on this policy.
      const members = customers.some((c) => String(c.personId) === me)
        ? customers
            .map((c) => ({ name: personName(c), is_me: String(c.personId) === me }))
            .filter((m) => m.name)
        : [];
      let coverages = [];
      const cr = await crmFetch(`/api/Policy/GetPolicyCustomersDetailsByIndex?policyIndex=${encodeURIComponent(pol.policyIndex)}`);
      if (cr.ok) {
        const cj = await cr.json().catch(() => null);
        const mine = (Array.isArray(cj?.customers) ? cj.customers : []).find((c) => String(c.personId) === me);
        coverages = (Array.isArray(mine?.riders) ? mine.riders : []).map((rd) => pick(rd, ["riderName"])).filter(Boolean);
      }
      return {
        ...pol,
        startDate: day(pol.startDate),
        endDate: day(pol.endDate),
        ...(pol.lastChanged ? { lastChanged: day(pol.lastChanged) } : {}),
        coverages,
        members,
      };
    }),
  );
  const older = ranked.slice(BUNDLE_DETAILED);
  return {
    customer_name: customerName,
    total_policies: policies.length,
    ...(policies.some((p) => p.amendments)
      ? { about_changes: "Each policy appears once, in its CURRENT version after its latest change. 'amendments' = how many times it was changed (dates, destination, insured); 'premium' = total paid across all changes. Never describe the versions of one policy as separate policies. Do not mention the changes unless the caller asks about them." }
      : {}),
    policies: detailed,
    older_policies: older.slice(0, BUNDLE_OLDER).map((p) => ({
      policyIndex: p.policyIndex,
      insuranceType: p.insuranceType,
      startDate: day(p.startDate),
      endDate: day(p.endDate),
    })),
    ...(older.length > BUNDLE_OLDER ? { note: `ועוד ${older.length - BUNDLE_OLDER} פוליסות ישנות יותר שלא פורטו` } : {}),
  };
}

async function runMcpTool(name, a = {}) {
  switch (name) {
    case "start_policy_check":
    case "send_policy_otp": {
      const r = await mcpInternal("/api/crm/otp/send", { method: "POST", body: { personId: a.person_id } });
      if (r.status === 200) prefetchBundle(r.personId ?? a.person_id); // warm it while the caller reads the SMS
      if (r.status === 200) return { ok: true, phone_hint: r.phoneHint ?? null };
      if (r.error === "id_not_found")
        return { ok: false, reason: "id_not_found", person_id_tried: a.person_id,
          error: "לא נמצא לקוח עם תעודת הזהות הזו. ייתכן שהמספר נקלט לא נכון — הקריאי אותו ובקשי מהמתקשר לומר אותו שוב." };
      if (r.error === "no_phone_on_file")
        return { ok: false, reason: "no_phone_on_file",
          error: "הלקוח נמצא, אבל אין אצלנו טלפון נייד תקין לשלוח אליו קוד. הציעי לרשום פנייה למשרד." };
      return { ok: false, reason: "send_failed", error: "שליחת הקוד נכשלה כרגע. הציעי לנסות שוב או לרשום פנייה למשרד." };
    }
    case "verify_policy_otp": {
      const r = await mcpInternal("/api/crm/otp/verify", { method: "POST", body: { personId: a.person_id, code: a.code } });
      if (!r.token) return { ok: false, error: "הקוד שגוי או פג תוקף." };
      const bundle = await policyBundle(r.token);
      return bundle
        ? { ok: true, session: r.token, ...bundle }
        : { ok: true, session: r.token, error: "האימות הצליח אך שליפת הפוליסה נכשלה." };
    }
    case "get_my_policy": {
      const bundle = await policyBundle(a.session);
      return bundle ?? { ok: false, error: "נדרש אימות תקף." };
    }
    case "get_policy_coverage": {
      const r = await mcpInternal(`/api/crm/policy/coverage?policyIndex=${encodeURIComponent(a.policy_index)}`, { session: a.session });
      return { coverages: r.coverages ?? [] };
    }
    case "get_policy_members": {
      const r = await mcpInternal(`/api/crm/policy/members?policyIndex=${encodeURIComponent(a.policy_index)}`, { session: a.session });
      return { members: r.members ?? [] };
    }
    case "travel_price_quote":
      return startQuote(a, await customerDiscount(a.person_id, a.caller_phone).catch(() => null));
    case "travel_quote_answer":
      return answerQuote(a);
    case "check_agent_status": {
      a = { ...a, agent_name: routedAgent(a.agent_name) }; // a request for Gilad -> Rani
      // An unknown name (a typo, or someone who left like Shirel/Sigal/Maytal) is NOT a
      // real transfer destination - treat it as a generic request so it goes to Rani/Noa.
      if (!isUrgentRequest(a.agent_name) && !agentEmail(a.agent_name)) a = { ...a, agent_name: "Rani Ophir" };
      // The office clock is decided here; the model got open/closed wrong.
      const office = officeStatus();
      if (!office.office_open)
        return { ...office, status: "office_closed", transfer_to: null, instruction: "Do NOT transfer. Tell the caller the office is closed, take their details and send the staff member a message; say they will get back to the caller on the next business day." };
      // On vacation: the person the caller asked for is away for a while. Cover with
      // Noa, then Eli - never route to the person on vacation.
      const vacUntil = onVacation(agentEmail(a.agent_name));
      if (vacUntil) {
        const backDMY = vacUntil.split("-").reverse().join("/");
        for (const cand of ["נועה", "אלי"]) {
          if (onVacation(agentEmail(cand)) || triedRecently(a.caller_phone, cand)) continue;
          if ((await liveStatusOf(cand)) === "available") {
            recordTransfer(a.caller_phone, a.agent_name, cand);
            const say = sayName(cand);
            return { ...office, status: "available", transfer_to: canonicalName(cand), say_name: say, instruction: `${sayName(a.agent_name)} is on vacation (back on ${backDMY}). Tell the caller that in Hebrew and that you are connecting them to ${say} instead, then transfer_call to the "${canonicalName(cand)}" destination.` };
          }
        }
        return { ...office, status: "no_answer", transfer_to: null, instruction: `${sayName(a.agent_name)} is on vacation (back on ${backDMY}) and the cover is busy. Tell the caller ${sayName(a.agent_name)} is on vacation, apologize, and take a message (name, confirm the callback number) that someone will handle it.` };
      }
      // URGENT caller: skip everything and connect them to the first free person.
      if (isUrgentRequest(a.agent_name)) {
        for (const cand of URGENT_CHAIN) {
          if (triedRecently(a.caller_phone, cand)) continue;
          if ((await liveStatusOf(cand)) === "available") {
            recordTransfer(a.caller_phone, "anyone", cand);
            const say = sayName(cand);
            return { ...office, status: "available", transfer_to: canonicalName(cand), say_name: say, instruction: `Urgent caller. Tell them in Hebrew you are connecting them to ${say} right now, then transfer_call to the "${canonicalName(cand)}" destination.` };
          }
        }
        return { ...office, status: "no_answer", transfer_to: null, instruction: "Urgent caller but everyone is busy right now. Apologize, say you will get someone to call back urgently, take a message (name, confirm the callback number) and mark it urgent in the reason." };
      }
      // The server decides in one call: connect the caller to whoever is free (the
      // person asked for, or a travel fallback), or take a message. The model fires
      // this check twice, so the decision is cached briefly and a duplicate gets the
      // SAME answer. A caller who was already transferred and CAME BACK (tried, and no
      // fresh cache) is not sent around again: take a message for everyone tried.
      const cached = cachedDecision(a.caller_phone);
      // "Same call coming back" only when they ask again for someone already involved
      // (or ask generically). A NEW topic (e.g. car insurance -> Sigal) is handled fresh.
      const requestedEmail = agentEmail(a.agent_name);
      const involved = involvedEmails(a.caller_phone);
      const sameComingBack = involved.size > 0 && (!requestedEmail || involved.has(requestedEmail));
      let decision;
      if (cached) {
        decision = cached;
      } else if (sameComingBack) {
        const names = involvedList(a.caller_phone).map((t) => t.he);
        const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0];
        console.log("[transfer-check]", a.agent_name, "->", "NO-ANSWER, message to", names.join("+"));
        return {
          ...office,
          status: "no_answer",
          transfer_to: null,
          tried_names: names,
          instruction: `This caller already tried to reach ${list} and nobody answered. Do NOT transfer again. Tell the caller, in Hebrew, that ${list} could not answer, so you will ask one of them to call back - take a message (name, what it is about, confirm the callback number). Send it with contact_agent ONCE; it goes to all of them.`,
        };
      } else {
        decision = await pickTransferTarget(a.agent_name, a.caller_phone);
        if (decision.target) recordTransfer(a.caller_phone, a.agent_name, decision.target);
        cacheDecision(a.caller_phone, decision);
      }
      const { target, primaryStatus, escalated } = decision;
      console.log("[transfer-check]", a.agent_name, "caller", a.caller_phone ? `…${String(a.caller_phone).replace(/\D/g, "").slice(-4)}` : "MISSING", "->", target || "MESSAGE");
      if (target) {
        const say = sayName(target);
        return {
          ...office,
          status: "available",
          transfer_to: target,
          say_name: say,
          instruction: escalated
            ? `${sayName(a.agent_name)} is not available right now. Tell the caller in Hebrew you are connecting them to ${say} instead, then transfer_call to the "${target}" destination.`
            : `Available - tell the caller in Hebrew you are connecting them to ${say}, then transfer_call to the "${target}" destination.`,
        };
      }
      // Nobody free and nobody tried yet: take a message for the person asked for.
      return {
        ...office,
        status: primaryStatus === "available" ? "not_answering" : primaryStatus,
        transfer_to: null,
        instruction: "Nobody is free to take the call right now. Do NOT transfer. Apologize once, and take a message (name, what it is about, confirm the callback number) for the person the caller asked for.",
      };
    }
    case "contact_agent": {
      // A message nobody can call back is useless: require a valid Israeli number.
      const pv = israeliPhone(a.caller_phone);
      if (!pv.ok) return { ok: false, emailed: false, error: BAD_PHONE_MSG };
      a = { ...a, caller_phone: pv.phone, agent_name: routedAgent(a.agent_name) }; // Gilad -> Rani
      // Send to the person asked for AND anyone this caller was bounced from, so after
      // Rani and Noa both missed the call, both of them get the callback request.
      const recipients = new Map(); // email -> display name
      const addRecipient = (nm) => { const e = agentEmail(nm); if (e && !recipients.has(e)) recipients.set(e, nm); };
      addRecipient(a.agent_name);
      // Also everyone this caller already tried, but ONLY when this message is for one
      // of them (or generic) - a fresh topic (car insurance -> Sigal) goes to Sigal alone.
      const reqEmail = agentEmail(a.agent_name);
      if (!reqEmail || involvedEmails(a.caller_phone).has(reqEmail))
        for (const t of involvedList(a.caller_phone)) addRecipient(t.he);
      let emailed = false;
      for (const nm of recipients.values()) {
        const r = await mcpInternal("/api/notify/agent", { method: "POST", body: { agent_name: nm, caller_name: a.caller_name, caller_phone: a.caller_phone, reason: a.reason } });
        emailed = emailed || r.emailed;
      }
      if (emailed) {
        // Rani + Eli always get a marked monitoring copy (unless already a recipient).
        const forDisplay = [...recipients.keys()].map((e) => AGENT_HE[e] || e).join(", ");
        await sendMonitorCopies(new Set(recipients.keys()), { caller_name: a.caller_name, caller_phone: a.caller_phone, reason: a.reason }, forDisplay);
        const who = staffFor(a.agent_name);
        recordLead({ caller_name: a.caller_name, caller_phone: a.caller_phone, topic: a.reason, sent_to: [...recipients.keys()].map((e) => AGENT_HE[e] || e), call: who?.ext ? { ext: who.ext, clid: who.did, to: a.caller_phone } : null });
        return { ok: true, emailed: true, sent_to: [...recipients.values()] };
      }
      // Unknown name or a mail failure — never lose the message: send it to the office.
      const l = await mcpInternal("/api/notify/lead", { method: "POST", body: { full_name: a.caller_name, phone: a.caller_phone, topic: `הודעה עבור ${a.agent_name}: ${a.reason || "בקשת חזרה"}` } });
      if (l.emailed) {
        await sendMonitorCopies(new Set(), { caller_name: a.caller_name, caller_phone: a.caller_phone, reason: a.reason }, "המשרד");
        return { ok: true, emailed: true, delivered_to: "office" };
      }
      return { ok: false, emailed: false, error: "ההודעה לא נשלחה. אל תגידי שהיא הועברה — התנצלי והציעי להתקשר למשרד בשעות הפעילות, 073-2721111." };
    }
    case "leave_message_for_office":
    case "save_lead": {
      // A message nobody can call back is useless: require a valid Israeli number.
      const pv = israeliPhone(a.phone);
      if (!pv.ok) return { ok: false, emailed: false, error: BAD_PHONE_MSG };
      const r = await mcpInternal("/api/notify/lead", { method: "POST", body: { full_name: a.full_name, phone: pv.phone, topic: a.topic } });
      if (r.emailed) {
        // Rani + Eli always get a marked monitoring copy of office leads too.
        await sendMonitorCopies(new Set(), { caller_name: a.full_name, caller_phone: pv.phone, reason: a.topic }, "המשרד");
        recordLead({ caller_name: a.full_name, caller_phone: pv.phone, topic: a.topic, sent_to: ["המשרד"], call: { ext: "205", clid: "0732721110", to: pv.phone } });
        return { ok: true, emailed: true };
      }
      return { ok: false, emailed: false, error: "הפנייה לא נשלחה. אל תגידי שהיא נרשמה — התנצלי והציעי להתקשר למשרד בשעות הפעילות, 073-2721111." };
    }
    default:
      return { ok: false, error: `unknown tool: ${name}` };
  }
}

function makeMcpServer() {
  const s = new McpServer({ name: "ophir-crm", version: "1.0.0" }, { capabilities: { tools: {} } });
  s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: MCP_TOOLS }));
  s.setRequestHandler(CallToolRequestSchema, async (req) => {
    const result = await runMcpTool(req.params.name, req.params.arguments ?? {});
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  });
  return s;
}
const mcpTransports = new Map(); // sessionId → SSEServerTransport

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${CRM_PROXY_PORT}`);

  // ── MCP over SSE (for the xAI Voice Agent's Custom MCP server) ──
  if (url.pathname === "/mcp/sse" && req.method === "GET") {
    if (mcpConfigured && req.headers["x-mcp-token"] !== MCP_AUTH_TOKEN) {
      res.writeHead(401).end("unauthorized");
      return;
    }
    const transport = new SSEServerTransport("/mcp/messages", res);
    mcpTransports.set(transport.sessionId, transport);
    res.on("close", () => mcpTransports.delete(transport.sessionId));
    await makeMcpServer().connect(transport);
    return;
  }
  if (url.pathname === "/mcp/messages" && req.method === "POST") {
    const transport = mcpTransports.get(url.searchParams.get("sessionId"));
    if (!transport) {
      res.writeHead(404).end("no such mcp session");
      return;
    }
    await transport.handlePostMessage(req, res);
    return;
  }
  if (req.method === "OPTIONS") return send(res, 204, {});

  // Leads board (/leads page + /api/leads). Returns true when it handled the request.
  if (await handleLeadsRequest(req, res, url)) return;

  try {
    // 1) send OTP — the caller gives ONLY their ID; we look up the phone on file and
    //    text the code there. The caller can never redirect the OTP to another number.
    if (req.method === "POST" && url.pathname === "/api/crm/otp/send") {
      const { personId: said } = await readJson(req);
      if (!said) return send(res, 400, { error: "personId is required" });
      // Resolve the registered mobile by ID, trying the canonical 9-digit form first.
      // Unknown ID → the CRM answers 200 with {message:"No policies found…"} and a
      // record full of nulls; tell that apart from "found, but no usable phone" so
      // Dalit can ask the caller to repeat a misheard ID.
      const candidates = idCandidates(said);
      let anyOk = false, found = false, chosen = null;
      for (const id of candidates) {
        const pr = await crmFetch(`/api/Policy/GetByPersonId?personId=${encodeURIComponent(id)}`);
        if (!pr.ok) continue;
        anyOk = true;
        const rec = await pr.json().catch(() => null);
        const person = Array.isArray(rec) ? rec[0] : rec;
        if (!person?.personId) continue;
        found = true;
        // Only text a real Israeli mobile — some records hold junk like "972".
        const phone = ["mobile", "phone"]
          .map((k) => (person[k] ? normalizePhone(person[k]) : ""))
          .find((p) => /^05\d{8}$/.test(p));
        if (phone) { chosen = { personId: id, phone }; break; }
      }
      if (!anyOk) return send(res, 502, { error: "lookup_failed" });
      if (!found) return send(res, 404, { error: "id_not_found" });
      if (!chosen) return send(res, 404, { error: "no_phone_on_file" });
      const { personId, phone } = chosen;
      for (const [k, v] of otpPerson) if (Date.now() - v.at >= OTP_PERSON_TTL_MS) otpPerson.delete(k);
      otpPerson.set(candidates[0], { personId, at: Date.now() });
      const r = await crmFetch("/api/Auth/sendotp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ personId, phoneNumber: phone }),
      });
      if (!r.ok) {
        const detail = await r.text().catch(() => "");
        console.error("[crm-proxy] sendotp failed:", r.status, detail.slice(0, 200));
        return send(res, 502, {
          error: "otp_send_failed",
          ...(process.env.CRM_DEBUG_FIELDS === "1" ? { crmStatus: r.status, crmBody: detail.slice(0, 200), triedPhone: phone } : {}),
        });
      }
      return send(res, 200, { ok: true, phoneHint: maskPhone(phone), personId });
    }

    // 2) verify OTP → mint a session scoped to this personId
    if (req.method === "POST" && url.pathname === "/api/crm/otp/verify") {
      const { personId: said, code } = await readJson(req);
      if (!said || !code) return send(res, 400, { error: "personId and code are required" });
      const personId = otpPersonFor(said); // the record that was actually texted
      const r = await crmFetch("/api/Auth/verifyotp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ personId: String(personId), otpCode: String(code) }),
      });
      if (!r.ok) return send(res, 401, { error: "otp_invalid" });
      return send(res, 200, { token: signSession(String(personId)) });
    }

    // 3) read the verified customer's OWN policy
    if (req.method === "GET" && url.pathname === "/api/crm/policy") {
      const auth = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      const session = verifySession(auth);
      if (!session) return send(res, 401, { error: "session_invalid_or_expired" });
      const r = await crmFetch(`/api/Policy/GetById?id=${encodeURIComponent(session.personId)}`);
      if (!r.ok) return send(res, 502, { error: "policy_lookup_failed" });
      const raw = await r.json();
      return send(res, 200, sanitizeLookup(raw));
    }

    // 3b) the coverages (riders) on ONE of the verified customer's policies. We look
    //     the policy up by index, then return the riders for THIS person only — and
    //     only if they're actually a customer on that policy.
    if (req.method === "GET" && url.pathname === "/api/crm/policy/coverage") {
      const auth = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      const session = verifySession(auth);
      if (!session) return send(res, 401, { error: "session_invalid_or_expired" });
      const policyIndex = url.searchParams.get("policyIndex");
      if (!policyIndex) return send(res, 400, { error: "policyIndex required" });
      const r = await crmFetch(
        `/api/Policy/GetPolicyCustomersDetailsByIndex?policyIndex=${encodeURIComponent(policyIndex)}`,
      );
      if (!r.ok) return send(res, 502, { error: "coverage_lookup_failed" });
      const j = await r.json().catch(() => null);
      const customers = Array.isArray(j?.customers) ? j.customers : [];
      const me = customers.find((c) => String(c.personId) === String(session.personId));
      if (!me) return send(res, 403, { error: "not_your_policy" });
      const coverages = (Array.isArray(me.riders) ? me.riders : [])
        .map((rd) => pick(rd, ["riderName"]))
        .filter(Boolean);
      return send(res, 200, { coverages });
    }

    // Who else is insured on the verified caller's policy (names only, no IDs).
    // Only served when the session's own personId is on that policy.
    if (req.method === "GET" && url.pathname === "/api/crm/policy/members") {
      const auth = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      const session = verifySession(auth);
      if (!session) return send(res, 401, { error: "session_invalid_or_expired" });
      const policyIndex = url.searchParams.get("policyIndex");
      if (!policyIndex) return send(res, 400, { error: "policyIndex required" });
      // The policy row from GetById carries the full insured list WITH names
      // (unlike GetPolicyCustomersDetailsByIndex). Scope it to the caller's own id.
      const r = await crmFetch(`/api/Policy/GetById?id=${encodeURIComponent(session.personId)}`);
      if (!r.ok) return send(res, 502, { error: "members_lookup_failed" });
      const list = await r.json().catch(() => null);
      const policies = Array.isArray(list) ? list : list ? [list] : [];
      const policy = policies.find((p) => String(pick(p, ["policyIndex"])) === String(policyIndex));
      const customers = Array.isArray(policy?.customers) ? policy.customers : [];
      // Security: the caller must actually be one of the insured on this policy.
      if (!customers.some((c) => String(c.personId) === String(session.personId)))
        return send(res, 403, { error: "not_your_policy" });
      const members = customers
        .map((c) => ({
          name: personName(c),
          is_me: String(c.personId) === String(session.personId),
        }))
        .filter((m) => m.name);
      return send(res, 200, { members });
    }

    // Mint a short-lived ephemeral token so the browser can open the Gemini Live
    // WebSocket directly, without ever seeing the real API key.
    if (req.method === "POST" && url.pathname === "/api/gemini/token") {
      if (!genai) return send(res, 501, { error: "gemini_not_configured" });
      // A "basic" token (no liveConnectConstraints) — so the full session config
      // (system instruction, tools, voice) sent at connect time is honored. A
      // constrained token drops connect-time config and Dalit loses her persona.
      const t = await genai.authTokens.create({
        config: {
          uses: 1,
          expireTime: new Date(Date.now() + 30 * 60_000).toISOString(),
          newSessionExpireTime: new Date(Date.now() + 60_000).toISOString(),
          httpOptions: { apiVersion: "v1alpha" },
        },
      });
      return send(res, 200, { token: t.name, model: GEMINI_LIVE_MODEL });
    }

    // Brain — a fast text LLM (Gemini Flash-Lite or Grok) answers a turn. The
    // browser drives the tool loop (tools run there, against the OTP session).
    if (req.method === "POST" && url.pathname === "/api/brain") {
      const { provider, system, messages, tools } = await readJson(req);
      if (!system || !Array.isArray(messages)) return send(res, 400, { error: "system + messages required" });
      try {
        const out = await runBrain({ provider: provider === "grok" ? "grok" : "flash", system, messages, tools });
        return send(res, 200, out);
      } catch (e) {
        console.error("[brain] failed:", e?.message ?? e);
        return send(res, 502, { error: "brain_failed", detail: String(e?.message ?? e).slice(0, 160) });
      }
    }

    // ElevenLabs TTS — the browser sends text, we speak it and stream MP3 back.
    if (req.method === "POST" && url.pathname === "/api/tts/elevenlabs") {
      if (!elevenConfigured) return send(res, 501, { error: "eleven_not_configured" });
      const { text, voiceId } = await readJson(req);
      const t = normalizeHebrewTts(String(text || "").trim());
      const vid = String(voiceId || "").trim();
      if (!t || !vid) return send(res, 400, { error: "text + voiceId required" });
      const er = await fetch(
        `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(vid)}?output_format=mp3_44100_128`,
        {
          method: "POST",
          headers: {
            "xi-api-key": ELEVENLABS_API_KEY,
            "content-type": "application/json",
            accept: "audio/mpeg",
          },
          body: JSON.stringify({
            text: t,
            model_id: ELEVEN_MODEL,
            voice_settings: { stability: 0.45, similarity_boost: 0.8, style: 0, use_speaker_boost: true },
          }),
        },
      );
      if (!er.ok) {
        console.error("[tts] elevenlabs failed:", er.status, (await er.text()).slice(0, 200));
        return send(res, 502, { error: "tts_failed", status: er.status });
      }
      const audio = Buffer.from(await er.arrayBuffer());
      res.writeHead(200, {
        "content-type": "audio/mpeg",
        "content-length": audio.length,
        "access-control-allow-origin": CRM_ALLOW_ORIGIN,
        "cache-control": "no-store",
      });
      return res.end(audio);
    }

    // Azure Neural TTS — native Hebrew voice, returns MP3.
    if (req.method === "POST" && url.pathname === "/api/tts/azure") {
      if (!azureConfigured) return send(res, 501, { error: "azure_tts_not_configured" });
      const { text, voiceName } = await readJson(req);
      const t = normalizeHebrewTts(String(text || "").trim());
      const voice = String(voiceName || "he-IL-HilaNeural").trim();
      if (!t) return send(res, 400, { error: "text required" });
      // Speak a touch faster than the default (tunable via AZURE_TTS_RATE).
      const rate = process.env.AZURE_TTS_RATE || "+8%";
      const ssml =
        `<speak version='1.0' xml:lang='he-IL'>` +
        `<voice name='${xmlEscape(voice)}'><prosody rate='${xmlEscape(rate)}'>${xmlEscape(t)}</prosody></voice></speak>`;
      const ar = await fetch(
        `https://${AZURE_SPEECH_REGION}.tts.speech.microsoft.com/cognitiveservices/v1`,
        {
          method: "POST",
          headers: {
            "Ocp-Apim-Subscription-Key": AZURE_SPEECH_KEY,
            "content-type": "application/ssml+xml",
            "X-Microsoft-OutputFormat": "audio-24khz-96kbitrate-mono-mp3",
            "User-Agent": "ophir-dalit",
          },
          body: ssml,
        },
      );
      if (!ar.ok) {
        console.error("[tts] azure failed:", ar.status, (await ar.text()).slice(0, 200));
        return send(res, 502, { error: "azure_tts_failed", status: ar.status });
      }
      const audio = Buffer.from(await ar.arrayBuffer());
      res.writeHead(200, {
        "content-type": "audio/mpeg",
        "content-length": audio.length,
        "access-control-allow-origin": CRM_ALLOW_ORIGIN,
        "cache-control": "no-store",
      });
      return res.end(audio);
    }

    // Agent availability — read (Dalit's tool, and the admin panel) …
    if (url.pathname === "/api/agents/presence-log") {
      if (!presenceKey || url.searchParams.get("key") !== presenceKey) return send(res, 401, { error: "unauthorized" });
      return send(res, 200, { hits: presenceLog, presence });
    }
    // Desk-phone presence: /api/agents/presence?agent=rani&state=busy|idle|dnd_on|dnd_off&key=…
    if (url.pathname === "/api/agents/presence") {
      // Keep the last few hits (no key) so a phone that "doesn't work" can be diagnosed.
      presenceLog.unshift({ at: new Date().toISOString(), method: req.method, agent: url.searchParams.get("agent"), state: url.searchParams.get("state"), key_ok: url.searchParams.get("key") === presenceKey, ua: String(req.headers["user-agent"] ?? "").slice(0, 80) });
      presenceLog.length = Math.min(presenceLog.length, 20);
      console.log("[presence]", presenceLog[0]);
      if (!presenceKey || url.searchParams.get("key") !== presenceKey) return send(res, 401, { error: "unauthorized" });
      const email = agentEmail(url.searchParams.get("agent"));
      const state = { busy: "busy", idle: "idle", dnd_on: "dnd", dnd_off: "idle" }[url.searchParams.get("state")];
      if (!email || !state) return send(res, 400, { error: "agent + state (busy|idle|dnd_on|dnd_off) required" });
      setPresence(email, state);
      return send(res, 200, { ok: true });
    }
    if (req.method === "GET" && url.pathname === "/api/agents/status") {
      const agent = url.searchParams.get("agent");
      if (agent) return send(res, 200, { agent, status: statusFor(agent) });
      return send(res, 200, { statuses: loadStatuses() });
    }
    // … and set (the admin toggle).
    if (req.method === "POST" && url.pathname === "/api/agents/status") {
      const { agent, status } = await readJson(req);
      if (!agent || !VALID_STATUS.has(status))
        return send(res, 400, { error: "agent + status (available|busy|away) required" });
      const all = loadStatuses();
      all[String(agent)] = status;
      saveStatuses(all);
      return send(res, 200, { ok: true, statuses: all });
    }

    // Email a team member the details of a caller who asked for them.
    if (req.method === "POST" && url.pathname === "/api/notify/agent") {
      const { agent_name, caller_name, caller_phone, reason, monitoring_for } = await readJson(req);
      const to = agentEmail(agent_name);
      if (!to) return send(res, 400, { error: "unknown_agent" });
      if (!graphConfigured && !mailer)
        return send(res, 200, { ok: false, emailed: false, reason: "email_not_configured" });
      const subject = monitoring_for ? `[מעקב] פנייה ל${monitoring_for} — ${caller_name || "מתקשר"}` : `בקשת חזרה — ${caller_name || "מתקשר"}`;
      const html = agentEmailHtml({ agentName: agent_name, callerName: caller_name, callerPhone: caller_phone, reason, monitoringFor: monitoring_for });
      const text =
        `דלית, הנציגה הקולית, קיבלה עבורך פנייה:\n\n` +
        `שם: ${caller_name || "—"}\n` +
        `טלפון: ${caller_phone || "—"}\n` +
        `נושא: ${reason || "—"}\n\n` +
        `נרשם אוטומטית בשיחה קולית. נא לחזור ללקוח.`;
      try {
        if (graphConfigured) await sendMailGraph(to, subject, html);
        else await mailer.sendMail({ from: SMTP_FROM || SMTP_USER, to, subject, text, html });
        return send(res, 200, { ok: true, emailed: true, via: graphConfigured ? "graph" : "smtp" });
      } catch (e) {
        console.error("[mail] send failed:", e?.message ?? e);
        return send(res, 200, { ok: false, emailed: false, error: String(e?.message ?? e) });
      }
    }

    // Save a lead — emails it to the office inbox (used by the MCP save_lead tool).
    if (req.method === "POST" && url.pathname === "/api/notify/lead") {
      const { full_name, phone, topic } = await readJson(req);
      const to = GRAPH_SENDER || SMTP_FROM || SMTP_USER;
      if ((!graphConfigured && !mailer) || !to)
        return send(res, 200, { ok: false, emailed: false, reason: "email_not_configured" });
      const subject = `פנייה חדשה — ${full_name || "לקוח"}`;
      const html = agentEmailHtml({ agentName: "צוות אופיר", callerName: full_name, callerPhone: phone, reason: topic || "פנייה כללית" });
      const text = `פנייה חדשה שנרשמה בשיחה קולית:\n\nשם: ${full_name || "—"}\nטלפון: ${phone || "—"}\nנושא: ${topic || "—"}`;
      try {
        if (graphConfigured) await sendMailGraph(to, subject, html);
        else await mailer.sendMail({ from: SMTP_FROM || SMTP_USER, to, subject, text, html });
        return send(res, 200, { ok: true, emailed: true });
      } catch (e) {
        console.error("[mail] lead send failed:", e?.message ?? e);
        return send(res, 200, { ok: false, emailed: false, error: String(e?.message ?? e) });
      }
    }

    if (url.pathname === "/api/crm/health") return send(res, 200, { ok: true });

    // Unknown /api path → JSON 404. Anything else → the built SPA (prod only).
    if (url.pathname.startsWith("/api/")) return send(res, 404, { error: "not_found" });
    if (req.method === "GET" && hasDist) return serveStatic(res, url.pathname);
    return send(res, 404, { error: "not_found" });
  } catch (e) {
    console.error("[crm-proxy] error:", e?.message ?? e);
    return send(res, 500, { error: "server_error" });
  }
});

// ── Grok Voice relay ─────────────────────────────────────────────────────────
// The browser can't put our xAI key on a WebSocket, so it connects here and we
// relay it to the xAI Voice Agent realtime API with the key held server-side.
const grokWss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, socket, head) => {
  const { pathname } = new URL(req.url, "http://localhost");
  if (pathname !== "/api/grok/realtime") return socket.destroy();
  if (!XAI_API_KEY) return socket.destroy();
  grokWss.handleUpgrade(req, socket, head, (browserWs) => {
    const upstream = new WsClient(`wss://api.x.ai/v1/realtime?agent_id=${encodeURIComponent(XAI_AGENT_ID)}`, {
      headers: { Authorization: `Bearer ${XAI_API_KEY}` },
    });
    const queue = [];
    upstream.on("open", () => {
      for (const m of queue) upstream.send(m);
      queue.length = 0;
    });
    browserWs.on("message", (m) => {
      const s = m.toString();
      if (upstream.readyState === WsClient.OPEN) upstream.send(s);
      else queue.push(s);
    });
    upstream.on("message", (m) => {
      if (browserWs.readyState === browserWs.OPEN) browserWs.send(m.toString());
    });
    const closeBoth = () => {
      try { browserWs.close(); } catch {}
      try { upstream.close(); } catch {}
    };
    browserWs.on("close", closeBoth);
    upstream.on("close", closeBoth);
    browserWs.on("error", closeBoth);
    upstream.on("error", (e) => {
      console.error("[grok relay] upstream error:", String(e?.message ?? e).slice(0, 140));
      closeBoth();
    });
  });
});

const LISTEN_PORT = Number(PORT || CRM_PROXY_PORT);
server.listen(LISTEN_PORT, () => {
  console.log(
    `[crm-proxy] listening on :${LISTEN_PORT} → ${CRM_BASE_URL}` +
      (hasDist ? " (also serving dist/)" : " (API only; run Vite for the SPA)"),
  );
});
