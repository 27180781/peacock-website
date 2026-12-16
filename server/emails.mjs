// Order emails (customer in their language, owner in Hebrew). Plain inline-styled HTML for mail clients.
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const money = (agorot, lang) => {
  const v = (agorot / 100).toLocaleString(lang === "he" ? "he-IL" : "en-US", { maximumFractionDigits: 2 });
  return lang === "he" ? `${v} ₪` : `₪${v}`;
};
const T = {
  en: {
    subject: (ref) => `Your PEACOCK order ${ref} is confirmed`,
    hello: (n) => `Thank you${n ? ", " + n.split(" ")[0] : ""}.`,
    intro: "We have received your payment and your order is being prepared. We will be in touch when it ships.",
    order: "Order", item: "Item", qty: "Qty", price: "Price", subtotal: "Subtotal", discount: "Promotion discount", shipping: "Shipping", free: "Free", total: "Total",
    shipTo: "Shipping to", coupon: "Coupon", invoice: "View your tax invoice / receipt", size: "Size", one: "One size",
    footer: "Questions? Simply reply to this email.",
    account: "Your personal account", accountP: "Your orders, their status and your invoices are always in your personal account on our site.", accountBtn: "Go to my account",
  },
  he: {
    subject: (ref) => `ההזמנה שלך בפיקוק ${ref} אושרה`,
    hello: (n) => `תודה${n ? " " + n.split(" ")[0] : ""}.`,
    intro: "קיבלנו את התשלום וההזמנה בהכנה. נעדכן כשהיא תצא למשלוח.",
    order: "הזמנה", item: "פריט", qty: "כמות", price: "מחיר", subtotal: "סכום ביניים", discount: "הנחת מבצע", shipping: "משלוח", free: "חינם", total: "סה״כ",
    shipTo: "כתובת למשלוח", coupon: "קופון", invoice: "לצפייה בחשבונית המס / קבלה", size: "מידה", one: "מידה אחת",
    footer: "שאלות? אפשר פשוט להשיב למייל הזה.",
    account: "האזור האישי שלך", accountP: "ההזמנות שלך, הסטטוס שלהן והחשבוניות נמצאים תמיד באזור האישי באתר.", accountBtn: "לאזור האישי",
  },
};

export function orderEmail({ evt, order, ref, paid, consistent, coupon, params, catalog, siteUrl, audience, lang, accountUrl }) {
  const t = T[lang] || T.he;
  const dir = lang === "he" ? "rtl" : "ltr", align = lang === "he" ? "right" : "left", end = lang === "he" ? "left" : "right";
  const d = evt.data || {};
  const doc = d.document;
  const name = d.payer?.name || params.name || "";
  const rows = (order?.lines || []).map((l) => {
    const p = catalog.products.find((x) => x.id === l.id);
    const color = catalog.colors[l.c]?.name?.[lang] || l.c;
    const size = l.s === "one" ? t.one : l.s;
    return `<tr><td style="padding:12px 0;border-bottom:1px solid #e4ddcf">${esc(p?.name?.[lang] || l.id)}<br><span style="color:#4f6670;font-size:13px">${esc(color)} · ${t.size} ${esc(size)}</span></td>
      <td style="padding:12px 8px;border-bottom:1px solid #e4ddcf;text-align:center">${l.q}</td>
      <td style="padding:12px 0;border-bottom:1px solid #e4ddcf;text-align:${end};white-space:nowrap">${money(l.total, lang)}</td></tr>`;
  }).join("");
  const sum = (label, val, strong) => `<tr><td colspan="2" style="padding:6px 0;${strong ? "font-weight:600;font-size:17px" : "color:#4f6670"}">${label}</td><td style="padding:6px 0;text-align:${end};${strong ? "font-weight:600;font-size:17px" : ""}">${val}</td></tr>`;
  const promoNames = (order?.promos || []).map((p) => p.name?.[lang] || p.name?.he || p.id).join(", ");
  const promoRows = order?.discount ? sum(esc(t.discount + (promoNames ? ` (${promoNames})` : "")), "−" + money(order.discount, lang)) : "";
  const shipLabel = t.shipping + (order?.methodName ? ` · ${esc(order.methodName[lang] || order.methodName.he)}` : "");
  const totals = order ? sum(t.subtotal, money(order.subtotal, lang)) + promoRows + sum(shipLabel, order.shipping ? money(order.shipping, lang) : t.free) + (coupon ? sum(`${t.coupon} ${esc(coupon.code)}`, "−" + money(coupon.discount, lang)) : "") + sum(t.total, money(paid ?? order.total, lang), true) : "";
  const address = [params.address, params.city].filter(Boolean).map(esc).join(", ");

  const ownerBlock = audience === "owner" ? `
    ${consistent ? "" : `<p style="background:#fff3cd;padding:12px;border:1px solid #d9a93f">⚠️ יש לבדוק: הסכום ששולם (${money(paid || 0, "he")}) לא תואם לפירוט ההזמנה, או שהפרטים לא הגיעו חתומים. אין לשלוח לפני בדיקה ברצף.</p>`}
    <p style="margin:0 0 6px"><b>לקוח:</b> ${esc(name)} · ${esc(d.payer?.email || params.email)} · <span dir="ltr">${esc(d.payer?.phone || params.phone)}</span></p>
    <p style="margin:0 0 6px"><b>כתובת:</b> ${address}</p>
    <p style="margin:0 0 6px"><b>תשלום:</b> ${esc(d.payment?.method || "")} ${esc(d.payment?.cardBrand || "")} ${d.payment?.cardLast4 ? "****" + esc(d.payment.cardLast4) : ""} · ${d.payment?.installments || 1} תשלומים · אישור ${esc(d.payment?.approvalNumber || "")}</p>
    <p style="margin:0 0 6px"><b>מסמך:</b> ${doc ? `${esc(doc.docTypeName)} ${esc(doc.docNumber)}` : `לא הופק${d.documentError ? " – " + esc(d.documentError) : ""}`}</p>
    ${evt.test ? '<p style="color:#b00">הודעת בדיקה מרצף – אין עסקה אמיתית.</p>' : ""}` : "";

  const subject = audience === "owner"
    ? `${evt.test ? "[בדיקה] " : ""}${consistent ? "" : "[לבדיקה] "}הזמנה חדשה ${ref} – ${money(paid || 0, "he")}`
    : (evt.test ? "[TEST] " : "") + t.subject(ref);

  const html = `<!DOCTYPE html><html lang="${lang}" dir="${dir}"><body style="margin:0;background:#f4eee2">
<div style="max-width:600px;margin:0 auto;background:#fbf8f2;font-family:Arial,Helvetica,sans-serif;color:#0b2f3a;direction:${dir};text-align:${align}">
 <div style="background:#0b2f3a;padding:26px;text-align:center"><a href="${esc(siteUrl)}" style="color:#f4eee2;text-decoration:none;font:500 26px Georgia,serif;letter-spacing:8px">PEACOCK</a><div style="color:#9fbcb8;font-size:12px;letter-spacing:3px;margin-top:4px">פיקוק</div></div>
 <div style="padding:32px 28px">
  ${audience === "customer" ? `<h1 style="font:400 26px Georgia,serif;margin:0 0 12px">${esc(t.hello(name))}</h1><p style="margin:0 0 24px;line-height:1.6;color:#4f6670">${t.intro}</p>` : `<h1 style="font:400 24px Georgia,serif;margin:0 0 16px">הזמנה חדשה באתר</h1>`}
  ${ownerBlock}
  <p style="margin:18px 0 8px;font-size:13px;letter-spacing:1px;color:#4f6670">${t.order} ${esc(ref)}</p>
  <table role="presentation" style="width:100%;border-collapse:collapse;font-size:15px">
   <tr><th style="text-align:${align};padding:8px 0;border-bottom:1px solid #0b2f3a;font-weight:500">${t.item}</th><th style="padding:8px;border-bottom:1px solid #0b2f3a;font-weight:500">${t.qty}</th><th style="text-align:${end};padding:8px 0;border-bottom:1px solid #0b2f3a;font-weight:500">${t.price}</th></tr>
   ${rows}${totals}
  </table>
  ${audience === "customer" && address ? `<p style="margin:24px 0 0;color:#4f6670;font-size:14px">${t.shipTo}: ${address}</p>` : ""}
  ${audience === "customer" && accountUrl ? `<div style="margin:30px 0 0;padding:20px;background:#f4eee2"><div style="font:400 19px Georgia,serif;margin:0 0 6px">${t.account}</div><p style="margin:0 0 14px;color:#4f6670;font-size:14px;line-height:1.6">${t.accountP}</p><a href="${esc(accountUrl)}" style="color:#0b2f3a;font-size:14px;letter-spacing:1px;text-decoration:underline">${t.accountBtn}</a></div>` : ""}
  ${doc?.shareUrl ? `<p style="margin:28px 0 0"><a href="${esc(doc.shareUrl)}" style="display:inline-block;background:#0b2f3a;color:#fff;text-decoration:none;padding:14px 26px;font-size:14px;letter-spacing:1px">${audience === "owner" ? "לחשבונית" : t.invoice}</a></p>` : ""}
 </div>
 <div style="border-top:1px solid #e4ddcf;padding:18px 28px;color:#4f6670;font-size:13px">${audience === "customer" ? t.footer : "נשלח אוטומטית משרת האתר."}</div>
</div></body></html>`;
  return { subject, html };
}

const CODE_T = {
  en: { subject: (c) => `${c} is your PEACOCK sign-in code`, hello: (n) => `Hello${n ? " " + n.split(" ")[0] : ""},`,
    p: "Here is your code to sign in to your personal account. It is valid for 10 minutes.", ignore: "If you did not ask to sign in, you can ignore this email." },
  he: { subject: (c) => `קוד הכניסה שלך לפיקוק: ${c}`, hello: (n) => `שלום${n ? " " + n.split(" ")[0] : ""},`,
    p: "זה הקוד לכניסה לאזור האישי שלך. הוא תקף ל-10 דקות.", ignore: "אם לא ביקשת להיכנס, אפשר להתעלם מהמייל הזה." },
};
export function loginCodeEmail({ code, lang, siteUrl, name }) {
  const t = CODE_T[lang] || CODE_T.he, dir = lang === "en" ? "ltr" : "rtl", align = lang === "en" ? "left" : "right";
  const html = `<!DOCTYPE html><html lang="${lang}" dir="${dir}"><body style="margin:0;background:#f4eee2">
<div style="max-width:560px;margin:0 auto;background:#fbf8f2;font-family:Arial,Helvetica,sans-serif;color:#0b2f3a;direction:${dir};text-align:${align}">
 <div style="background:#0b2f3a;padding:26px;text-align:center"><a href="${esc(siteUrl)}" style="color:#f4eee2;text-decoration:none;font:500 26px Georgia,serif;letter-spacing:8px">PEACOCK</a><div style="color:#9fbcb8;font-size:12px;letter-spacing:3px;margin-top:4px">פיקוק</div></div>
 <div style="padding:32px 28px">
  <p style="margin:0 0 10px;font-size:16px">${esc(t.hello(name))}</p>
  <p style="margin:0 0 22px;line-height:1.6;color:#4f6670">${t.p}</p>
  <div dir="ltr" style="text-align:center;font:600 34px Arial,Helvetica,sans-serif;letter-spacing:10px;padding:18px;background:#f4eee2">${esc(code)}</div>
  <p style="margin:22px 0 0;color:#4f6670;font-size:13px">${t.ignore}</p>
 </div>
</div></body></html>`;
  return { subject: t.subject(code), html };
}
