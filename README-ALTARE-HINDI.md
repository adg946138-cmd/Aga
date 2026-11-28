# Canara Live Payment Monitor — Altare Setup (Hindi)

## क्या करता है
- Node.js + Express वेबसाइट और Socket.IO लाइव डैशबोर्ड एक ही पोर्ट पर चलाता है।
- Gmail IMAP IDLE से INBOX में नए ईमेल की सूचना सुनता है; हर सेकंड polling नहीं करता।
- Canara credit ईमेल से रकम, UPI reference, sender, date और balance निकालने की कोशिश करता है।
- Transaction history केवल RAM में अधिकतम 50 रिकॉर्ड; restart पर history और Gmail connection credentials मिट जाते हैं।
- कोई Supabase/Firebase/बाहरी database नहीं।

## Altare पर सेटअप
1. ZIP extract करें। `app` फोल्डर की सामग्री GitHub repository के root में upload करें।
2. https://console.altare.gg पर login करें।
3. Apps → New app → GitHub repository चुनें और repository connect करें।
4. Runtime Node.js चुनें (Node 20+), start command `npm start` रखें।
5. App variables/secrets में ये सेट करें:
   - `DASHBOARD_PASSWORD` = कम-से-कम 12 अक्षरों का मजबूत password
   - `SESSION_SECRET` = कम-से-कम 32 अक्षरों का random secret
   - `CANARA_FROM_EMAIL` = Canara Bank के ईमेल का वास्तविक From address (पहले ईमेल header देखकर पुष्टि करें; खाली भी छोड़ सकते हैं)
6. App को deploy करें। Altare Apps में `$PORT` मिलता है; कोड `PORT` और `APP_PORT` दोनों पढ़ता है।
7. Deploy के बाद Altare द्वारा दिए HTTPS URL पर dashboard खोलें। Dashboard password से login करें, Gmail ID और Google App Password डालें, फिर Connect दबाएँ।

## अगर Console के Servers वाला Node.js template इस्तेमाल करें
- New Server में Node.js template चुनें।
- Network tab में allocated port देखें। Startup variable `APP_PORT` में वही port डालें।
- Files में इस फोल्डर की files upload करें। Startup command `npm start` रखें।
- Node app `0.0.0.0` और allocated port पर listen करता है।
- Server template पर public URL `http://address:port` हो सकता है; custom domain/HTTPS built-in न मानें। HTTPS के बिना public internet पर Gmail App Password न डालें। HTTPS देने वाला Altare Apps deployment बेहतर है।

## सुरक्षा / सीमाएँ
- Gmail App Password केवल अपने HTTPS dashboard पर डालें; चैट या GitHub में कभी न डालें।
- Server logs में credentials print न करें।
- IMAP IDLE event-driven है; bank/Gmail delivery delay हो सकती है, instant delivery की guarantee नहीं।
- Connection टूटने पर reconnect होगा, लेकिन server restart के बाद Gmail को dashboard से फिर connect करना पड़ेगा क्योंकि credentials RAM में ही हैं।
- RAM-only sessions/transactions restart पर खो जाते हैं।
- यह email alert parser है, बैंक/UPI का आधिकारिक payment verification नहीं। भुगतान देने से पहले बैंक/UPI record से पुष्टि करें।
- Canara sender allowlist में वास्तविक From address डालें; अनुमान न लगाएँ।
