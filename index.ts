// Supabase Edge Function: notify
// Sends emails when:
//   - a candidate submits an application  -> email to recruiter + "received" email to candidate
//   - a recruiter changes the status      -> email to candidate
//   - someone sends a contact message     -> email to recruiter
//
// Called by Database Webhooks (see SETUP.md).

// HOW EMAILS ARE SENT (the first one that is configured is used, or force one with MAIL_PROVIDER):
//   gas     Google Apps Script relay (free, uses your Gmail)  needs GAS_URL, GAS_SECRET        <- easiest
//   resend  Resend.com HTTP API                               needs RESEND_API_KEY, MAIL_FROM
//   brevo   Brevo.com HTTP API                                needs BREVO_API_KEY, MAIL_FROM (a verified sender)
//   smtp    Gmail SMTP                                        needs GMAIL_USER, GMAIL_APP_PASSWORD
//           (Supabase may block SMTP ports. If the Logs say "connection refused" or time out, use gas/resend/brevo.)

const GMAIL_USER = Deno.env.get("GMAIL_USER") ?? "";                 // e.g. support.apexlark@gmail.com
const GMAIL_APP_PASSWORD = Deno.env.get("GMAIL_APP_PASSWORD") ?? ""; // 16-character Google app password
const NOTIFY_TO = Deno.env.get("NOTIFY_TO") ?? GMAIL_USER;           // recruiter inbox
const SECRET = Deno.env.get("WEBHOOK_SECRET") ?? "";                 // any long random text
const SITE_URL = (Deno.env.get("SITE_URL") ?? "").replace(/\/$/, ""); // e.g. https://apexlark.cv

// ---- Text messages (optional). Leave TEXT_PROVIDER unset to send emails only. ----
// TEXT_PROVIDER can be one or more of: whatsapp, twilio   (comma separated, e.g. "whatsapp,twilio")
const TEXT_PROVIDER = (Deno.env.get("TEXT_PROVIDER") ?? "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
// WhatsApp Cloud API (Meta)
const WA_TOKEN = Deno.env.get("WA_TOKEN") ?? "";
const WA_PHONE_ID = Deno.env.get("WA_PHONE_ID") ?? "";
const WA_LANG = Deno.env.get("WA_LANG") ?? "en";
const WA_TEMPLATE_RECEIVED = Deno.env.get("WA_TEMPLATE_RECEIVED") ?? "apex_application_received";
const WA_TEMPLATE_STATUS = Deno.env.get("WA_TEMPLATE_STATUS") ?? "apex_status_update";
// Twilio (SMS, or WhatsApp when TWILIO_FROM starts with "whatsapp:")
const TWILIO_SID = Deno.env.get("TWILIO_SID") ?? "";
const TWILIO_TOKEN = Deno.env.get("TWILIO_TOKEN") ?? "";
const TWILIO_FROM = Deno.env.get("TWILIO_FROM") ?? "";

const LABEL: Record<string, string> = {
  received: "Application received",
  resume_review: "Resume reviewed",
  exam: "Exam stage",
  interview: "Interview stage",
  selected: "Selected",
  rejected: "Not selected this time",
};

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));

// ---- Editable email templates -------------------------------------------------------------
// The recruiter edits these in the dashboard (Content > Emails). They are saved in the
// `email_templates` table. If a template is missing or the table cannot be read, these defaults are used.
// Placeholders: {{first_name}} {{name}} {{role}} {{duration}} {{status}} {{tracking_id}} {{track_link}}
const SB_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SB_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

export type Tpl = { subject: string; heading: string; body: string };
const UPDATES = "We will keep you updated as your application moves forward.";
const TRACK_LINE = "\n\nTrack your application: {{track_link}}";
export const DEFAULT_TEMPLATES: Record<string, Tpl> = {
  received: {
    subject: "We received your application – Apex Lark",
    heading: "Thank you, {{first_name}}!",
    body: "Hi {{first_name}},\n\nWe have received your application for {{role}} ({{duration}}).\n\nYour tracking ID: {{tracking_id}}\nCurrent status: {{status}}\n\nKeep this ID. You can use it any time to check your application status. Our team will review your resume and contact you about the next steps." + TRACK_LINE,
  },
  resume_review: {
    subject: "Application update: Resume reviewed",
    heading: "Your application: Resume reviewed",
    body: "Hi {{first_name}},\n\nGood news! Our team has reviewed your resume for {{role}}.\n\nCurrent status: {{status}}\nTracking ID: {{tracking_id}}\n\n" + UPDATES + TRACK_LINE,
  },
  exam: {
    subject: "Application update: Exam stage",
    heading: "Your application: Exam stage",
    body: "Hi {{first_name}},\n\nYour application for {{role}} has moved to the exam stage. Our team will share the exam details with you soon. Please check your email and phone regularly.\n\nCurrent status: {{status}}\nTracking ID: {{tracking_id}}" + TRACK_LINE,
  },
  interview: {
    subject: "Application update: Interview stage",
    heading: "Your application: Interview stage",
    body: "Hi {{first_name}},\n\nGreat progress! Your application for {{role}} is now at the interview stage. Our team will contact you to schedule it.\n\nCurrent status: {{status}}\nTracking ID: {{tracking_id}}" + TRACK_LINE,
  },
  selected: {
    subject: "Congratulations! You are selected – Apex Lark",
    heading: "Congratulations, {{first_name}}!",
    body: "Hi {{first_name}},\n\nCongratulations! You have been selected for the {{role}} internship ({{duration}}). Our team will contact you shortly with the next details.\n\nCurrent status: {{status}}\nTracking ID: {{tracking_id}}" + TRACK_LINE,
  },
  rejected: {
    subject: "Application update – Apex Lark",
    heading: "Your application: update",
    body: "Hi {{first_name}},\n\nThank you for your interest in the {{role}} internship. We are not able to select you this time. You are welcome to apply again in the future.\n\nCurrent status: {{status}}\nTracking ID: {{tracking_id}}" + TRACK_LINE,
  },
};

const PLACEHOLDER = /(\{\{\s*\w+\s*\}\})/;

// Plain text (subject, heading, text messages)
export function renderText(str: string, vars: Record<string, string>): string {
  return str.replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k) => (k in vars ? vars[k] : m));
}

// HTML (email body). Everything the recruiter or candidate typed is escaped.
export function renderHtml(str: string, vars: Record<string, string>): string {
  const out = str.split(PLACEHOLDER).map((part) => {
    const m = part.match(/^\{\{\s*(\w+)\s*\}\}$/);
    if (!m) return esc(part);
    const k = m[1];
    if (!(k in vars)) return esc(part);
    const v = vars[k];
    if (k === "tracking_id") return `<b style="color:#0A6CFF;letter-spacing:1px">${esc(v)}</b>`;
    if (k === "status") return `<b>${esc(v)}</b>`;
    if (k === "track_link") return v ? `<a href="${esc(v)}" style="color:#0A6CFF;font-weight:bold">${esc(v)}</a>` : "";
    return esc(v);
  }).join("");
  return out.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean).map((p) => `<p>${p.replace(/\n/g, "<br>")}</p>`).join("\n");
}

async function loadTemplate(key: string): Promise<Partial<Tpl> | null> {
  try {
    if (!SB_URL || !SB_SERVICE_KEY) return null;
    const res = await fetch(`${SB_URL}/rest/v1/email_templates?key=eq.${encodeURIComponent(key)}&select=subject,heading,body&limit=1`, {
      headers: { apikey: SB_SERVICE_KEY, Authorization: `Bearer ${SB_SERVICE_KEY}` },
    });
    if (!res.ok) return null;
    const rows = await res.json();
    return Array.isArray(rows) && rows[0] ? rows[0] : null;
  } catch {
    return null;
  }
}

// ---- Sending email (several providers) -----------------------------------------------------
type Mail = { from: string; to: string; subject: string; html: string; replyTo?: string };
type Mailer = { provider: string; send: (m: Mail) => Promise<void>; close: () => Promise<void> };

const MAIL_PROVIDER = (Deno.env.get("MAIL_PROVIDER") ?? "").toLowerCase().trim();
const MAIL_FROM = Deno.env.get("MAIL_FROM") ?? "";
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const BREVO_API_KEY = Deno.env.get("BREVO_API_KEY") ?? "";
const GAS_URL = Deno.env.get("GAS_URL") ?? "";
const GAS_SECRET = Deno.env.get("GAS_SECRET") ?? "";

export function pickProvider(): string {
  if (MAIL_PROVIDER) return MAIL_PROVIDER;
  if (GAS_URL) return "gas";
  if (RESEND_API_KEY) return "resend";
  if (BREVO_API_KEY) return "brevo";
  return "smtp";
}

// Names (never values) of the secrets that are missing for the chosen provider.
export function missingConfig(provider: string): string[] {
  const need: Record<string, [string, string][]> = {
    smtp: [["GMAIL_USER", GMAIL_USER], ["GMAIL_APP_PASSWORD", GMAIL_APP_PASSWORD]],
    resend: [["RESEND_API_KEY", RESEND_API_KEY], ["MAIL_FROM", MAIL_FROM]],
    brevo: [["BREVO_API_KEY", BREVO_API_KEY], ["MAIL_FROM or GMAIL_USER", MAIL_FROM || GMAIL_USER]],
    gas: [["GAS_URL", GAS_URL], ["GAS_SECRET", GAS_SECRET]],
  };
  const list = need[provider];
  if (!list) return [`MAIL_PROVIDER "${provider}" is not one of gas, resend, brevo, smtp`];
  return list.filter(([, v]) => !v).map(([n]) => n);
}

export const fromAddress = () => MAIL_FROM || `Apex Lark <${GMAIL_USER}>`;

function parseFrom(f: string): { name: string; email: string } {
  const m = f.match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  return m ? { name: m[1].replace(/^"|"$/g, ""), email: m[2] } : { name: "Apex Lark", email: f.trim() };
}

async function httpFail(provider: string, res: Response): Promise<never> {
  const t = (await res.text().catch(() => "")).slice(0, 300);
  throw new Error(`${provider} answered ${res.status}: ${t}`);
}

export function makeMailer(): Mailer {
  const provider = pickProvider();
  if (provider === "resend") {
    return {
      provider,
      send: async (m) => {
        const res = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({ from: m.from, to: [m.to], subject: m.subject, html: m.html, reply_to: m.replyTo }),
        });
        if (!res.ok) await httpFail("Resend", res);
      },
      close: async () => {},
    };
  }
  if (provider === "brevo") {
    return {
      provider,
      send: async (m) => {
        const s = parseFrom(m.from);
        const res = await fetch("https://api.brevo.com/v3/smtp/email", {
          method: "POST",
          headers: { "api-key": BREVO_API_KEY, "Content-Type": "application/json", accept: "application/json" },
          body: JSON.stringify({
            sender: { name: s.name, email: s.email },
            to: [{ email: m.to }],
            subject: m.subject,
            htmlContent: m.html,
            ...(m.replyTo ? { replyTo: { email: m.replyTo } } : {}),
          }),
        });
        if (!res.ok) await httpFail("Brevo", res);
      },
      close: async () => {},
    };
  }
  if (provider === "gas") {
    return {
      provider,
      send: async (m) => {
        const res = await fetch(GAS_URL, {
          method: "POST",
          headers: { "Content-Type": "text/plain" },
          body: JSON.stringify({ secret: GAS_SECRET, to: m.to, subject: m.subject, html: m.html, replyTo: m.replyTo ?? "", name: parseFrom(m.from).name || "Apex Lark" }),
          redirect: "follow",
        });
        const j = await res.json().catch(() => null);
        if (!res.ok || !j || j.ok !== true) throw new Error(`Apps Script relay failed: ${(j && j.error) || res.status}`);
      },
      close: async () => {},
    };
  }
  // smtp (default). The library is loaded only when needed.
  // deno-lint-ignore no-explicit-any
  let client: any = null;
  return {
    provider: "smtp",
    send: async (m) => {
      if (!client) {
        const { SMTPClient } = await import("https://deno.land/x/denomailer@1.6.0/mod.ts");
        client = new SMTPClient({ connection: { hostname: "smtp.gmail.com", port: 465, tls: true, auth: { username: GMAIL_USER, password: GMAIL_APP_PASSWORD } } });
      }
      await client.send({ from: m.from, to: m.to, replyTo: m.replyTo, subject: m.subject, content: "auto", html: m.html });
    },
    close: async () => { if (client) await client.close(); },
  };
}

async function candidateEmail(client: Mailer, from: string, key: string, r: Record<string, string>) {
  const def = DEFAULT_TEMPLATES[key] ?? DEFAULT_TEMPLATES.received;
  const row = await loadTemplate(key);
  const pick = (v: unknown, d: string) => (typeof v === "string" && v.trim() ? v : d);
  const tpl: Tpl = { subject: pick(row?.subject, def.subject), heading: pick(row?.heading, def.heading), body: pick(row?.body, def.body) };
  const name = String(r.name ?? "").trim();
  const vars: Record<string, string> = {
    name,
    first_name: name.split(/\s+/)[0] || "there",
    role: String(r.role ?? ""),
    duration: String(r.duration ?? ""),
    status: LABEL[key] ?? key,
    tracking_id: String(r.tracking_code ?? ""),
    track_link: SITE_URL ? `${SITE_URL}/track/?id=${encodeURIComponent(r.tracking_code ?? "")}` : "",
  };
  await client.send({
    from,
    to: r.email,
    subject: renderText(tpl.subject, vars).replace(/[\r\n]+/g, " ").trim(),
    html: wrap(renderText(tpl.heading, vars).replace(/[\r\n]+/g, " ").trim(), renderHtml(tpl.body, vars)),
  });
}

const wrap = (title: string, body: string) => `
<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;border:1px solid #dce6f5;border-radius:16px;overflow:hidden">
  <div style="background:linear-gradient(120deg,#0A6CFF,#00B8D9);color:#fff;padding:20px 24px;font-size:20px;font-weight:bold">Apex Lark</div>
  <div style="padding:24px;color:#0B1B33;line-height:1.6">
    <h2 style="margin:0 0 12px;font-size:20px">${esc(title)}</h2>
    ${body}
    <p style="color:#53627C;font-size:13px;margin-top:24px">Elevate · Innovate · Excel<br>Questions? Reply to this email or write to ${esc(GMAIL_USER)}.</p>
  </div>
</div>`;

// Turns "98765 43210", "+91 98765-43210", "09876543210" into "919876543210". Returns "" if it does not look valid.
export function phoneDigits(p: unknown): string {
  let d = String(p ?? "").replace(/\D/g, "");
  if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  if (d.length === 10) d = "91" + d;
  return d.length >= 11 && d.length <= 15 ? d : "";
}

const oneLine = (s: unknown, max = 60) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);

export function textBody(kind: "received" | "status", r: Record<string, string>, label: string): string {
  const track = SITE_URL ? ` Track it any time: ${SITE_URL}/track/?id=${r.tracking_code}` : "";
  return kind === "received"
    ? `Hello ${oneLine(r.name)}, we received your Apex Lark application for ${oneLine(r.role)}. Tracking ID: ${r.tracking_code}. Current status: ${label}.${track}`
    : `Hello ${oneLine(r.name)}, your Apex Lark application (${oneLine(r.role)}) has an update. Current status: ${label}. Tracking ID: ${r.tracking_code}.${track}`;
}

async function sendWhatsApp(to: string, kind: "received" | "status", r: Record<string, string>, label: string) {
  if (!WA_TOKEN || !WA_PHONE_ID) { console.error("WhatsApp is not configured (WA_TOKEN / WA_PHONE_ID)"); return; }
  // Template variables (create the templates exactly like in SETUP.md):
  //   received: {{1}} name, {{2}} role, {{3}} tracking ID, {{4}} current status, {{5}} track link
  //   status:   {{1}} name, {{2}} role, {{3}} current status, {{4}} tracking ID, {{5}} track link
  const link = SITE_URL ? `${SITE_URL}/track/?id=${r.tracking_code}` : "our website";
  const params = kind === "received"
    ? [r.name, r.role, r.tracking_code, label, link]
    : [r.name, r.role, label, r.tracking_code, link];
  const res = await fetch(`https://graph.facebook.com/v20.0/${WA_PHONE_ID}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${WA_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to,
      type: "template",
      template: {
        name: kind === "received" ? WA_TEMPLATE_RECEIVED : WA_TEMPLATE_STATUS,
        language: { code: WA_LANG },
        components: [{ type: "body", parameters: params.map((t) => ({ type: "text", text: oneLine(t, 200) })) }],
      },
    }),
  });
  if (!res.ok) console.error("WhatsApp failed", res.status, await res.text());
}

async function sendTwilio(to: string, body: string) {
  if (!TWILIO_SID || !TWILIO_TOKEN || !TWILIO_FROM) { console.error("Twilio is not configured"); return; }
  const wa = TWILIO_FROM.startsWith("whatsapp:");
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Messages.json`, {
    method: "POST",
    headers: { Authorization: "Basic " + btoa(`${TWILIO_SID}:${TWILIO_TOKEN}`), "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ From: TWILIO_FROM, To: wa ? `whatsapp:+${to}` : `+${to}`, Body: body }),
  });
  if (!res.ok) console.error("Twilio failed", res.status, await res.text());
}

// Sends the tracking ID and current status as a text message. Never throws, so the emails are not affected.
export async function sendText(r: Record<string, string>, kind: "received" | "status", label: string) {
  if (!TEXT_PROVIDER.length) return;
  const to = phoneDigits(r.phone);
  if (!to) { console.error("No valid phone number for", r.tracking_code); return; }
  for (const prov of TEXT_PROVIDER) {
    try {
      if (prov === "whatsapp") await sendWhatsApp(to, kind, r, label);
      else if (prov === "twilio") await sendTwilio(to, textBody(kind, r, label));
    } catch (err) {
      console.error(`${prov} text failed`, err);
    }
  }
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-webhook-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// The dashboard "Send test email" button calls this function with the logged-in recruiter's token.
async function isRecruiter(req: Request): Promise<boolean> {
  const auth = req.headers.get("authorization") ?? "";
  if (!/^Bearer\s+\S+/i.test(auth) || !SB_URL) return false;
  const apikey = Deno.env.get("SUPABASE_ANON_KEY") ?? SB_SERVICE_KEY;
  try {
    const res = await fetch(`${SB_URL}/auth/v1/user`, { headers: { Authorization: auth, apikey } });
    if (!res.ok) return false;
    const u = await res.json();
    return !!(u && u.id);
  } catch {
    return false;
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  // deno-lint-ignore no-explicit-any
  let p: any = {};
  try { p = await req.json(); } catch { return json({ ok: false, error: "Bad request" }, 400); }

  // ---- Test email from the dashboard ----
  if (p && p.test === true) {
    if (!(await isRecruiter(req))) return json({ ok: false, error: "Please log in as a recruiter first." }, 401);
    const to = String(p.to ?? "").trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return json({ ok: false, error: "Enter a valid email address." }, 400);
    const provider = pickProvider();
    const missing = missingConfig(provider);
    if (missing.length) return json({ ok: false, provider, error: `Missing in Edge Function secrets: ${missing.join(", ")}` });
    const mailer = makeMailer();
    try {
      await mailer.send({ from: fromAddress(), to, subject: "Apex Lark test email", html: wrap("It works!", `<p>This is a test email from your Apex Lark website.</p><p>Sent using: <b>${esc(provider)}</b></p>`) });
      return json({ ok: true, provider });
    } catch (err) {
      console.error("Test email failed", err);
      return json({ ok: false, provider, error: String((err as Error)?.message ?? err).slice(0, 300) });
    } finally {
      await mailer.close().catch(() => {});
    }
  }

  // ---- Database webhook ----
  if (!SECRET || req.headers.get("x-webhook-secret") !== SECRET) return json({ ok: false, error: "forbidden" }, 403);

  const r = p.record ?? {};
  const mailer = makeMailer();
  const from = fromAddress();
  const errors: string[] = [];
  const attempt = async (label: string, fn: () => Promise<unknown>) => {
    try { await fn(); } catch (err) {
      console.error(`${label} failed`, err);
      errors.push(`${label}: ${String((err as Error)?.message ?? err).slice(0, 200)}`);
    }
  };

  try {
    if (p.table === "applications" && p.type === "INSERT") {
      await attempt("recruiter email", () => mailer.send({
        from, to: NOTIFY_TO, replyTo: r.email,
        subject: `New application: ${r.name} (${r.role})`,
        html: wrap("New application", `
          <p><b>${esc(r.name)}</b> applied for <b>${esc(r.role)}</b> (${esc(r.duration)}).</p>
          <p>Tracking ID: <b>${esc(r.tracking_code)}</b><br>Email: ${esc(r.email)}<br>Phone: ${esc(r.phone)}<br>City: ${esc(r.city)}<br>
          Qualification: ${esc(r.qual)}, ${esc(r.college)}<br>Skills: ${esc(r.skills)}</p>
          <p>Open the Recruiter dashboard to review the resume.</p>`),
      }));
      await attempt("candidate email", () => candidateEmail(mailer, from, "received", r));
      await sendText(r, "received", LABEL.received);
    } else if (p.table === "applications" && p.type === "UPDATE" && r.status !== p.old_record?.status) {
      const label = LABEL[r.status] ?? r.status;
      await attempt("candidate email", () => candidateEmail(mailer, from, r.status, r));
      await sendText(r, "status", label);
    } else if (p.table === "messages" && p.type === "INSERT") {
      await attempt("recruiter email", () => mailer.send({
        from, to: NOTIFY_TO, replyTo: r.email,
        subject: `New message: ${r.subject || "Website enquiry"} from ${r.name}`,
        html: wrap("New website message", `
          <p><b>${esc(r.name)}</b> (${esc(r.email)}${r.phone ? ", " + esc(r.phone) : ""})</p>
          <p style="white-space:pre-wrap;background:#f4f8ff;padding:12px;border-radius:10px">${esc(r.message)}</p>
          <p>Reply directly to this email to answer them.</p>`),
      }));
    }
  } finally {
    await mailer.close().catch(() => {});
  }
  return json({ ok: errors.length === 0, provider: mailer.provider, errors }, errors.length ? 502 : 200);
});
