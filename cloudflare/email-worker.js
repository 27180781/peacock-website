// Cloudflare Email Worker for the PEACOCK internal mailbox.
// Email Routing → Routing rules → Catch-all address → Action "Send to a Worker" → this worker.
// Every message sent to any address in the domain is posted, as is, to the site's /api/mail/inbound,
// and shows up in the admin under "דואר".
//
// Worker settings → Variables and Secrets:
//   INBOX_URL     https://peacock-style.com/api/mail/inbound   (shown in the admin, "דואר" → "הגדרות")
//   INBOX_SECRET  the secret shown there (type: Secret)
//   FALLBACK_TO   optional: a verified destination address that gets the message if the site is down
export default {
  async email(message, env) {
    const raw = await new Response(message.raw).arrayBuffer();
    let lastError = "";
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const r = await fetch(env.INBOX_URL, {
          method: "POST",
          headers: {
            "content-type": "message/rfc822",
            "x-mail-secret": env.INBOX_SECRET,
            "x-mail-from": message.from,
            "x-mail-to": message.to,
          },
          body: raw,
        });
        if (r.ok) return;
        lastError = `HTTP ${r.status}`;
        if (r.status === 401 || r.status === 413) break; // wrong secret or too large: retrying will not help
      } catch (e) {
        lastError = String(e && e.message || e);
      }
      await new Promise((ok) => setTimeout(ok, attempt * 1500));
    }
    console.log("inbox delivery failed:", lastError);
    if (env.FALLBACK_TO) await message.forward(env.FALLBACK_TO);
    else message.setReject("Mailbox temporarily unavailable, please try again later");
  },
};
