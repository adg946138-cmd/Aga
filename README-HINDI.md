# Canara Gmail IMAP IDLE Monitor — Railway

यह Node.js वेबसाइट Gmail के INBOX को IMAP IDLE से सुनती है। नया Canara Bank CREDITED ईमेल मिलने पर Amount, UPI Ref, sender और उपलब्ध balance निकालकर WebSocket से Dashboard पर दिखाती है। कोई Supabase/Firebase/database नहीं है। Transactions और Gmail credentials केवल process RAM में रहते हैं।

## जरूरी बातें
- Railway Free unlimited/guaranteed 24x7 नहीं है। $1 मासिक usage credit और service sleep/usage limits लागू हो सकती हैं।
- IMAP IDLE polling नहीं है; Gmail नया message उपलब्ध कराए तो event आता है। Bank/Gmail delivery latency की guarantee नहीं है।
- Server restart/deploy होने पर Gmail credentials और RAM transaction list मिट جائیں گے; Dashboard पर फिर Gmail connect करना होगा।
- First connect पर पुराना inbox history import नहीं होता; सिर्फ उसके बाद आने वाले emails monitor होते हैं.
- Email alert को payment proof न मानें; महत्वपूर्ण payment bank/UPI ledger से verify करें.

## Railway deploy (फोन से)
1. ZIP extract करें। सभी files GitHub repository में upload करें; `public` folder सहित.
2. Railway → New Project → Deploy from GitHub Repo → repository चुनें.
3. Variables में ये जोड़ें:
   - `DASHBOARD_PASSWORD`: कम-से-कम 12 characters का मजबूत Dashboard password.
   - `SESSION_SECRET`: कम-से-कम 32 characters का random secret. उदाहरण बनाने के लिए किसी password manager का उपयोग करें; नीचे command भी है.
   - `CANARA_FROM_EMAIL`: वैकल्पिक; Canara के email का exact From address. जब तक exact sender confirm न हो, इसे न जोड़ें.
4. Railway Settings → Networking → Generate Domain.
5. HTTPS domain खोलें, Dashboard password से login करें, Gmail ID और Google App Password डालकर Connect Gmail दबाएँ.
6. Gmail में IMAP enabled होना चाहिए. Google Account में 2-Step Verification चालू करके App Password बनाएँ. App Password किसी के साथ share न करें.

SESSION_SECRET generate करने का तरीका (किसी trusted terminal में):
`openssl rand -hex 32`

## Gmail configuration
- Host: `imap.gmail.com`
- Port: `993`
- TLS: enabled
- Username: पूरा Gmail address
- Password: Google App Password (सामान्य Gmail password नहीं)

## Optional sender filter
अगर Canara Bank alert email का exact From address पता है, Railway Variables में `CANARA_FROM_EMAIL` जोड़ें. अनुमान से address न डालें. गलत sender डालने पर emails ignore होंगे.

## Parser
Parser `CREDITED`, `INR ... has been CREDITED`, और `UPI Ref No.` को पहचानता है. Canara के email template में बदलाव हो तो `extractTransaction()` को उस template के अनुसार update करना होगा.

## Security / limits
- HTTPS domain का ही उपयोग करें.
- Gmail App Password browser localStorage/cookie में save नहीं होता; server RAM में रहता है.
- Dashboard session in-memory है; restart पर sessions भी reset होंगे.
- यह single-owner starter project है; multi-user SaaS के लिए नहीं.
- Email sender address alone spoof हो सकता है. इसे irreversible wallet credit या goods release का अकेला आधार न बनाएँ.
- IMAP IDLE connection टूटने पर reconnect backoff 3s से 60s तक है. Reconnect के बाद RAM में रखे last UID से नए emails catch-up करता है.
