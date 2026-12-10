/**
 * Apex Lark email relay (Google Apps Script)
 * Sends emails from YOUR Gmail account when the Supabase "notify" function asks it to.
 * Free. No domain needed. Limit: about 100 emails a day with a normal Gmail account.
 *
 * SETUP (5 minutes)
 * 1. Sign in to the Gmail account you want the emails to come from (for example support.apexlark@gmail.com).
 * 2. Go to script.google.com > New project. Delete the sample code and paste this whole file.
 * 3. Change SECRET below to a long random text. Keep a copy: you need the same text in Supabase.
 * 4. Click Deploy > New deployment > type "Web app".
 *      Execute as: Me
 *      Who has access: Anyone
 *    Click Deploy, then Authorize access and allow it to send email for you.
 * 5. Copy the Web app URL (it ends with /exec).
 * 6. Supabase > Edge Functions > Secrets, add:
 *      GAS_URL    = the Web app URL
 *      GAS_SECRET = the same SECRET text
 * 7. Redeploy the notify function if you changed its code. In the dashboard open
 *    Content > Emails and press "Send test email".
 *
 * If you change this script later: Deploy > Manage deployments > Edit > New version.
 */
var SECRET = 'CHANGE-THIS-TO-A-LONG-RANDOM-TEXT';

function doPost(e) {
  try {
    var d = JSON.parse(e.postData.contents);
    if (!d || d.secret !== SECRET) return out_({ ok: false, error: 'Wrong secret' });
    var mail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
    if (!mail.test(String(d.to || ''))) return out_({ ok: false, error: 'Bad recipient address' });
    var opts = { htmlBody: String(d.html || ''), name: String(d.name || 'Apex Lark') };
    if (d.replyTo && mail.test(String(d.replyTo))) opts.replyTo = String(d.replyTo);
    MailApp.sendEmail(String(d.to), String(d.subject || 'Apex Lark').slice(0, 200),
      'Please open this email in a mail app that can show HTML.', opts);
    return out_({ ok: true, remaining: MailApp.getRemainingDailyQuota() });
  } catch (err) {
    return out_({ ok: false, error: String(err).slice(0, 200) });
  }
}

function doGet() {
  return out_({ ok: true, info: 'Apex Lark mail relay is running' });
}

function out_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
