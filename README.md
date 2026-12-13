# PEACOCK · פיקוק

אתר המותג פיקוק. אתר סטטי בעברית (RTL), מוגש על ידי nginx בקונטיינר.

## פריסה ל-CapRover
1. ב-CapRover: Apps → Create New App (למשל `peacock`).
2. Deployment → Method 3: Deploy from GitHub, עם הריפו הזה וענף `main`.
   לחלופין מהמחשב: `caprover deploy -a peacock`.
3. HTTP Settings: לחבר דומיין ולהפעיל HTTPS כשהדומיין מוכן.

## מבנה
- `site/index.html` – האתר (בית, קולקציה, מוצר, סיפור המותג, צור קשר).
- `Dockerfile`, `nginx.conf`, `captain-definition` – פריסה.

הפריטים, המחירים ופרטי הקשר הם תוכן לדוגמה.
