// Supabase Edge Function: notify
// Sends emails (through Gmail SMTP) when:
//   - a candidate submits an application  -> email to recruiter + "received" email to candidate
//   - a recruiter changes the status      -> email to candidate
//   - someone sends a contact message     -> email to recruiter
//
// Called by Database Webhooks (see SETUP.md).

import { SMTPClient } from "https://deno.land/x/denomailer@1.6.0/mod.ts";

const GMAIL_USER = Deno.env.get("GMAIL_USER")!;                 // e.g. support.apexlark@gmail.com
const GMAIL_APP_PASSWORD = Deno.env.get("GMAIL_APP_PASSWORD")!; // 16-character Google app password
const NOTIFY_TO = Deno.env.get("NOTIFY_TO") ?? GMAIL_USER;      // recruiter inbox
const SECRET = Deno.env.get("WEBHOOK_SECRET")!;                 // any long random text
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

Deno.serve(async (req) => {
  if (req.headers.get("x-webhook-secret") !== SECRET) return new Response("forbidden", { status: 403 });

  const p = await req.json(); // { type, table, record, old_record }
  const r = p.record ?? {};
  const client = new SMTPClient({
    connection: { hostname: "smtp.gmail.com", port: 465, tls: true, auth: { username: GMAIL_USER, password: GMAIL_APP_PASSWORD } },
  });
  const from = `Apex Lark <${GMAIL_USER}>`;
  const trackUrl = SITE_URL ? `${SITE_URL}/track/?id=${encodeURIComponent(r.tracking_code ?? "")}` : "";
  const track = SITE_URL ? `<p><a href="${trackUrl}" style="color:#0A6CFF;font-weight:bold">Track your application status</a></p>` : "";

  try {
    if (p.table === "applications" && p.type === "INSERT") {
      await client.send({
        from, to: NOTIFY_TO, replyTo: r.email,
        subject: `New application: ${r.name} (${r.role})`,
        content: "auto",
        html: wrap("New application", `
          <p><b>${esc(r.name)}</b> applied for <b>${esc(r.role)}</b> (${esc(r.duration)}).</p>
          <p>Tracking ID: <b>${esc(r.tracking_code)}</b><br>Email: ${esc(r.email)}<br>Phone: ${esc(r.phone)}<br>City: ${esc(r.city)}<br>
          Qualification: ${esc(r.qual)}, ${esc(r.college)}<br>Skills: ${esc(r.skills)}</p>
          <p>Open the Recruiter dashboard to review the resume.</p>`),
      });
      await client.send({
        from, to: r.email,
        subject: "We received your application – Apex Lark",
        content: "auto",
        html: wrap(`Thank you, ${r.name}!`, `
          <p>We have received your application for <b>${esc(r.role)}</b> (${esc(r.duration)}).</p>
          <p style="background:#f4f8ff;border:2px dashed #cbd7e3;border-radius:12px;padding:12px 16px;text-align:center">Your tracking ID<br><b style="font-size:24px;letter-spacing:2px;color:#0A6CFF">${esc(r.tracking_code)}</b></p>
          <p>Current status: <b>Application received</b></p>
          <p>Keep this ID. You can use it any time to check your application status.</p>
          <p>Our team will review your resume and contact you about the next steps.</p>${track}`),
      });
      await sendText(r, "received", LABEL.received);
    } else if (p.table === "applications" && p.type === "UPDATE" && r.status !== p.old_record?.status) {
      const label = LABEL[r.status] ?? r.status;
      const extra = r.status === "selected"
        ? "<p>Congratulations! Our team will contact you shortly with the next details.</p>"
        : r.status === "rejected"
        ? "<p>Thank you for your interest. You are welcome to apply again in the future.</p>"
        : "<p>We will keep you updated as your application moves forward.</p>";
      await client.send({
        from, to: r.email,
        subject: `Application update: ${label}`,
        content: "auto",
        html: wrap(`Your application: ${label}`, `<p>Hi ${esc(r.name)}, your application for <b>${esc(r.role)}</b> is now at the stage: <b>${esc(label)}</b>.</p><p>Tracking ID: <b>${esc(r.tracking_code)}</b></p>${extra}${track}`),
      });
      await sendText(r, "status", label);
    } else if (p.table === "messages" && p.type === "INSERT") {
      await client.send({
        from, to: NOTIFY_TO, replyTo: r.email,
        subject: `New message: ${r.subject || "Website enquiry"} from ${r.name}`,
        content: "auto",
        html: wrap("New website message", `
          <p><b>${esc(r.name)}</b> (${esc(r.email)}${r.phone ? ", " + esc(r.phone) : ""})</p>
          <p style="white-space:pre-wrap;background:#f4f8ff;padding:12px;border-radius:10px">${esc(r.message)}</p>
          <p>Reply directly to this email to answer them.</p>`),
      });
    }
  } finally {
    await client.close();
  }
  return new Response("ok");
});
