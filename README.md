# PEACOCK · פיקוק

אתר המותג פיקוק, באנגלית (ברירת מחדל) ובעברית, עם רכישה באתר.
שרת Node קטן בלי תלויות (`server/`) מגיש את האתר (`site/`) ואת ה-API של הקופה.

## איך עובדת הרכישה
1. הלקוח ממלא בקופה (`#checkout`) שם, מייל, טלפון וכתובת.
2. השרת מחשב את הסכום לפי `site/catalog.js` (המחירים באגורות, כולל מע"מ) ומוסיף משלוח לפי ההגדרות.
3. השרת יוצר ברצף **embed-session** על דף תשלום בסכום פתוח. הסכום, פרטי הלקוח ופירוט ההזמנה נעולים, ו-`ref` הוא מספר ההזמנה (`PC-XXXXXXXX`).
4. דף התשלום של רצף (נדרים פלוס) נפתח בתוך האתר. פרטי הכרטיס לא עוברים דרך השרת שלנו.
5. אחרי התשלום רצף מפיקה חשבונית מס / קבלה (320) ושולחת webhook חתום (`payment_page.paid`) ל-`/api/webhooks/retzef`.
6. השרת מאמת את החתימה ושולח דרך מערכת המיילים (mail.retsef.co.il) אישור הזמנה ללקוח, בשפה שלו, עם קישור לחשבונית, והודעה לבעל העסק. הודעה כפולה לא נשלחת פעמיים (Idempotency-Key לפי `eventId`).

אין בסיס נתונים: פירוט ההזמנה נשמר בהערה של התשלום וחוזר ב-webhook החתום.
כשהקופה לא מוגדרת, האתר עובד כרגיל וכפתור התשלום מציג "הרכישה תיפתח בקרוב".

## משתני סביבה (CapRover → האפליקציה → App Configs → Environmental Variables)
| משתנה | מה |
|---|---|
| `RETZEF_API_KEY` | מפתח API של העסק ברצף (`iek_...`) |
| `RETZEF_BUSINESS_ID` | מזהה העסק ברצף |
| `RETZEF_PAY_LINK_ID` / `RETZEF_PAY_LINK_SLUG` | המזהה וה-slug של דף התשלום (סכום פתוח, הטמעה מופעלת לדומיין האתר) |
| `RETZEF_WEBHOOK_SECRET` | הסוד (`whsec_...`) של ה-webhook של הדף, שמכוון ל-`https://<האתר>/api/webhooks/retzef` |
| `MAILER_API_KEY` | `mk_test_...` לבדיקה (לא שולח באמת), `mk_live_...` לייצור |
| `MAIL_FROM` | כתובת השולח, בדומיין מאומת במערכת המיילים (במפתח בדיקה כל כתובת) |
| `MAIL_FROM_NAME` | ברירת מחדל `PEACOCK` |
| `MAIL_REPLY_TO` | לאן הלקוח עונה (לא חובה) |
| `OWNER_EMAIL` | לאן נשלחת הודעה על כל הזמנה |
| `SITE_URL` | כתובת האתר, לקישורים במיילים |
| `SHIPPING_FEE_AGOROT` | דמי משלוח באגורות (ברירת מחדל 0) |
| `FREE_SHIPPING_OVER_AGOROT` | משלוח חינם מעל (ברירת מחדל 100000 = 1,000 ₪) |
| `MAX_INSTALLMENTS` | מספר תשלומים מרבי (לא חובה) |
| `DATABASE_URL` | חיבור ל-PostgreSQL, למשל `postgres://peacock:<סיסמה>@srv-captain--peacock-db:5432/peacock`. בלי זה המערכת רצה בזיכרון בלבד ושינויים נמחקים בכל פריסה |
| `ADMIN_PASSWORD` | סיסמת הכניסה למערכת הניהול (`/admin`). בלי זה מערכת הניהול סגורה |
| `ACCOUNT_SESSION_SECRET` | לא חובה. חותם את הכניסות של לקוחות לאזור האישי; בלעדיו נוצר סוד אקראי ונשמר במסד |
| `ADMIN_SESSION_SECRET` | מחרוזת אקראית ארוכה לחתימת הכניסה (לא חובה; בלעדיה צריך להיכנס מחדש אחרי כל פריסה) |

בדף התשלום ברצף כדאי לכבות את שליחת המסמך למשלם (`payerDocumentEmail: off`) ואת המייל לבעל העסק, כי האתר שולח את שניהם.

## אזור אישי ללקוחות (`#account`)
התשלום הראשון של לקוח פותח לו חשבון אוטומטית לפי המייל (טבלת `pk_customers`; גם הזמנות קודמות פותחות חשבונות).
במייל אישור ההזמנה יש קישור שמכניס ישר לאזור האישי (תקף 30 יום). אין סיסמאות: בכניסה רגילה הלקוח מזין מייל ומקבל
קוד חד-פעמי בן 6 ספרות (10 דקות, 5 ניסיונות) דרך מערכת המיילים. באזור האישי: כל ההזמנות עם הסטטוס שנקבע במערכת הניהול
(התקבלה / נשלחה / נמסרה / בוטלה), הפריטים, הסכום וקישור לחשבונית המס / קבלה, ועריכת שם, טלפון וכתובת. כשהלקוח מחובר, הקופה
מתמלאת בפרטים שלו. הכניסה נשמרת 30 יום בעוגייה חתומה (HttpOnly).

## מערכת ניהול (`/admin`)
כניסה בסיסמה (`ADMIN_PASSWORD`). מנהלים בה מוצרים (שם ותיאור בעברית ובאנגלית, קטגוריה, מחיר, חדש/מוצג),
צבעים, קטגוריות ומידות, מלאי לכל צבע ומידה, תמונות (אפשר לשייך לצבע), הזמנות ששולמו וגיבוי.
האתר והקופה קוראים מאותם נתונים, ולכן שינוי מופיע מיד. הקופה מסרבת למכור מעבר למלאי, וכל תשלום מאושר
מוריד מלאי פעם אחת בלבד (לפי מזהה האירוע). הנתונים והתמונות נשמרים ב-PostgreSQL (טבלאות `pk_*`, נוצרות לבד);
בהפעלה ראשונה על מסד ריק הקטלוג נטען מ-`site/catalog.js`.

### הקמת מסד הנתונים ב-CapRover
1. Apps → One-Click Apps → PostgreSQL. שם האפליקציה למשל `peacock-db`, סיסמה חזקה, משתמש ומסד `peacock`.
2. באפליקציית האתר → App Configs → Environmental Variables: `DATABASE_URL=postgres://peacock:<סיסמה>@srv-captain--peacock-db:5432/peacock`, וגם `ADMIN_PASSWORD`.
3. Save & Update. ב-`/api/health` יופיע `"db":true`.
גיבוי: מהמסך "גיבוי" במערכת הניהול, ו/או גיבוי של CapRover לאפליקציית ה-Postgres.

## בדיקות
`cd server && npm ci && npm test` (ועם `TEST_DATABASE_URL` גם מול PostgreSQL אמיתי): מערכת ניהול, מלאי, קופה, משלוח, דחיית פריטים מזויפים, webhook חתום, כפילויות ומיילים, מול גרסאות מדומות של רצף ומערכת המיילים.

## פריסה
כל דחיפה ל-`main` נפרסת ל-CapRover דרך GitHub Actions (`.github/workflows/deploy.yml`), עם הסודות
`CAPROVER_SERVER`, `CAPROVER_APP_NAME`, `CAPROVER_APP_TOKEN`. הקונטיינר מאזין בפורט 80.

## Product packs
New products can ship in code as a pack: `server/packs/<id>/pack.json` plus its images. At startup each pack is applied once
(remembered in `pk_settings.packs`): missing colors, categories, products and images are added, nothing edited in admin is
overwritten, and a product deleted in admin is not brought back. Current pack: `ss27-skirts` (summer 2027 skirts).
