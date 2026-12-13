# PEACOCK · פיקוק

אתר המותג פיקוק. אתר סטטי בעברית (RTL), מוגש על ידי nginx בקונטיינר.

## פריסה ל-CapRover
1. ב-CapRover: Apps → Create New App (למשל `peacock`).
2. Deployment → Method 3: Deploy from GitHub, עם הריפו הזה וענף `main`.
   לחלופין מהמחשב: `caprover deploy -a peacock`.
3. HTTP Settings: לחבר דומיין ולהפעיל HTTPS כשהדומיין מוכן.

## כתובות
- זמנית: https://peacock-website.caprover.clicker.co.il/
- קבועה: תחובר בהמשך (CapRover → HTTP Settings)

## מבנה
- `site/index.html` – האתר (בית, קולקציה, מוצר, סיפור המותג, צור קשר).
- `Dockerfile`, `nginx.conf`, `captain-definition` – פריסה.

הפריטים, המחירים ופרטי הקשר הם תוכן לדוגמה.

## פריסה אוטומטית מ-GitHub
כל דחיפה ל-`main` נפרסת ל-CapRover דרך GitHub Actions (`.github/workflows/deploy.yml`).
יש להגדיר ב-Settings → Secrets and variables → Actions:
- `CAPROVER_SERVER` – כתובת לוח הבקרה, למשל `https://captain.example.com`
- `CAPROVER_APP_NAME` – שם האפליקציה ב-CapRover
- `CAPROVER_APP_TOKEN` – מ-CapRover: האפליקציה → Deployment → Enable App Token
