# 🔎 QAYTA AUDIT VA VERIFIKATSIYA HISOBOTI (`ALL_SYSTEM_CODE_2.txt`)

**Tekshirilgan kod bazasi:** 93 ta fayl (43 858 qator)  
**Maqsad:** Avvalgi `AI_AGENT_FIX_INSTRUCTIONS.md` topshiriqlarining bajarilishini tekshirish, yangi kiritilgan xatolar (regression) va yashirin zaifliklarni aniqlash.

---

## 1. Yangilangan 10 Ballik Baho (Oldingi ➔ Hozirgi ➔ Maqsad)

| Yo'nalish | Oldingi baho | Hozirgi baho | Maqsad | Izoh |
| :--- | :---: | :---: | :---: | :--- |
| **1. Tizim Arxitekturasi** | 7.5 | **8.6 / 10** | 9.3 | `constants.js`, yagona `groupNormalizer`, yagona `aiRateLimiter`, `scheduleWatcherService` modullashtirildi, dublikatlar tozalandi. |
| **2. Performance & 512MB RAM** | 7.1 | **8.9 / 10** | 9.5 | Rust bounded pool + `mallopt(M_ARENA_MAX, 2)`, EduPage zero-copy Buffer, lazy `sharp`, `RenderSemaphore(1)`, UTC+5 arifmetika, `getMe()` kesh a'lo bajarilgan. |
| **3. Xavfsizlik (Security)** | 6.4 | **8.5 / 10** | 9.4 | Cross-widget ACL, Zod, CORS/CSP, UGC IDOR, ZIP-bomb himoya, header-only `initData`, Socket.IO rate-limit zo'r. 2 ta kichik AI quota bo'shlig'i qolgan. |
| **4. Kengayish & Barqarorlik** | 6.9 | **7.9 / 10** | 9.3 | Webhook, Lua rate-limiter, BullMQ offload qo'shildi, **lekin 4 ta jiddiy P0 runtime xato** (quyida) production'da muammo chiqarishi mumkin. |
| **UMUMIY O'RTACHA BAHO** | **7.0 / 10** | **8.5 / 10** | **9.4 / 10** | **Katta sakrash (+1.5 ball)!** Quyidagi P0 xatolar tuzatilgach, loyiha haqiqiy **9.3–9.5/10** darajaga chiqadi. |

---

## 2. Oldingi Topshiriqlarning Bajarilish Nazorati (Checklist)

| Vazifa | Holat | Izoh |
| :--- | :---: | :--- |
| **1.1** Cross-Widget ACL, Zod, CORS/CSP (`widgetServer.js`) | ✅ To'liq | `ALLOWED_ACTIONS_BY_TYPE`, Zod max 50 savol, restricted CORS/CSP, `widgetPayloadStore` TTL sinxronlash a'lo qilingan. |
| **1.2** UGC IDOR (`wizardFlow.js`) | ✅ 95% | `cbManageSubj`, `cbManageTest`, `cbCtExist`, `cbDeleteTest` himoyalangan. Admin boshqaning testini o'chirishda kichik nomutanosiblik bor. |
| **1.3** Postgres Circuit Breaker (`postgres.js`) | ⚠️ **XATO BOR** | `isTransientPgError` va `DB_POOL_MAX=8` to'g'ri, **lekin `HALF_OPEN` permanent deadlock xatosi bor!** |
| **1.4** Rust `rayon` pool + `mallopt` (`rust-core/`) | ✅ A'lo | `INDEXER_POOL` (default 2 thread) + Linux `mallopt(M_ARENA_MAX, 2)` qo'shilgan! *(Eslatma: Linux `.node` binari qayta compile qilinishi shart.)* |
| **1.5** EduPage 8.2MB Zero-Copy (`edupageClient.js`, `timetableIndexer.js`) | ✅ A'lo | `httpPostBuffer`, MD5 buffer hash, atomic disk Buffer write, direct gzip Redis, cold-boot disk MD5 — to'liq va toza! |
| **1.6** OOM DoS & ZIP-Bomb (`api/admin.js`, `adminHandlers.js`, `utils.js`) | ⚠️ **XATO BOR** | `downloadFile` maxBytes va ZIP CD tekshiruvi zo'r, **lekin `POST /api/admin/timetable/upload` global `2mb` limit tufayli bloklanadi!** |
| **2.1** Lazy `sharp`, `RenderSemaphore(1)`, `imageMemoryCache(3)` | ✅ To'liq | `@sentry/profiling-node` olib tashlangan, `sharp` lazy-load qilingan, RAM tejash to'liq ishlaydi. |
| **2.2** Atomic Lua Rate Limiter & Shared Queue Conn | ✅ To'liq | `RATE_LIMIT_LUA` va `sharedQueueConn` to'g'ri. Graceful shutdown'da external Redis connectionni yopishni qo'shish maqsadga muvofiq. |
| **2.3** Cron & Broadcast -> BullMQ (`workers.js`, `adminHandlers.js`) | ⚠️ **XATO BOR** | Navbatga o'tkazilgan, **lekin `batch-broadcast` (100 user × concurrency 10) Telegram 429 flood keltirib chiqaradi** va `smart-briefing` xatolarni yutib yuboradi. |
| **2.4** Ephemeral Logger, UTC+5 Date, `getMe()` kesh, Hard Exit | ✅ To'liq | `ENABLE_FILE_LOGS`, pure UTC+5, `getCachedBotUsername`, 3s `uncaughtException` hard-exit to'liq bajarilgan. |
| **3.1** Telegram Webhook Rejimi (`index.js`) | ⚠️ **KRITIK XATO** | Webhook route va secret token to'g'ri, **lekin `webhookReply: false` o'rnatilmagan!** Production'da `USE_WEBHOOK=true` yoqilsa botning yarmi buziladi. |
| **3.2** Yagona AI Rate Limiter & Prompt Injection Guard | ⚠️ **XATO BOR** | `aiHandlers.js` da global hisoblagich **2 marta** oshiriladi va 50/500 limit ziddiyati bor; `docxImportFlow.js` / `aiDocxHealer.js` da bo'shliq qolgan. |
| **3.3** Socket.IO Rate Limiter & 1 Host = 1 Room | ✅ To'liq | `createSocketRateLimiter(15, 5000)` va `getActiveRoomByHost` to'g'ri ishlaydi. |
| **3.4** Duplikatlarni tozalash, `constants.js`, `diagnostics` | ✅ 95% | `scheduleWatcherService` 2 ta toza modulga bo'lingan. Bir nechta dead import va `/diagnostics` dagi breaker chaqiruvi qolgan. |

---

## 3. Topilgan Yangi va Yashirin Kamchiliklar (Batafsil Tahlil)

### 🔴 P0 — KRITIK (Production'ga chiqishdan oldin SHARTLI ravishda tuzatish kerak)

#### P0-1. PostgreSQL Circuit Breaker `HALF_OPEN` Permanent Deadlock (`src/lib/postgres.js` + `src/core/circuitBreaker.js`)
Bu eng xavfli yashirin xatodir. Ikkita mexanizm birlashib, PostgreSQL bir marta `OPEN` bo'lgach **qayta tiklanmasdan abadiy bloklanib qolishiga** olib keladi:
1. `isPostgresAvailable()` (`postgres.js:50`) ichida `postgresBreaker.canAttempt()` chaqirilmoqda!
   - Breaker `OPEN` bo'lib 30 soniya o'tgach, istalgan repozitoriy `if (isPostgresAvailable())` ni chaqiradi.
   - `canAttempt()` holatni `HALF_OPEN` ga o'tkazadi va **`isProbing = true`** qilib `true` qaytaradi.
   - Darhol keyingi qatorda `pgQuery(...)` chaqiriladi va u yana `postgresBreaker.canAttempt()` ni tekshiradi!
   - `canAttempt()` esa `HALF_OPEN && isProbing === true` ni ko'rib **`false` qaytaradi** va `CircuitBreaker:postgres is OPEN` xatosini otadi!
   - `recordFailure()` ham, `recordSuccess()` ham chaqirilmaydi — natijada `isProbing` **abadiy `true` bo'lib qoladi** va Postgres butunlay o'lik holatda qotib qoladi!
2. Bundan tashqari, agar `HALF_OPEN` probe so'rovi muvaffaqiyatli bazaga ulanib, lekin oddiy SQL xatosi (masalan, `23505` duplicate key) qaytarsa, `isTransientPgError(err)` `false` bo'lgani uchun `recordSuccess()` ham, `recordFailure()` ham chaqirilmaydi va yana `isProbing = true` qotib qoladi!
3. `CircuitBreaker` klassida `HALF_OPEN` probe uchun timeout (`probeStartedAt`) mavjud emas.

**Yechim:**
- `CircuitBreaker` ga side-effect'siz `isOpen()` / `isAvailable()` (read-only) metodini qo'shish va `isPostgresAvailable()` faqat shundan foydalanishi shart (`canAttempt()` ni FAQAT `query()` va `withTransaction()` chaqirsin).
- `query()` va `withTransaction()` ichida `!isTransientPgError(err)` bo'lsa `postgresBreaker.recordSuccess()` chaqirilsin (chunki baza tirik va javob qaytardi!).
- `CircuitBreaker` da `HALF_OPEN` uchun 15 soniyalik `probeTimeoutMs` xavfsizlik mexanizmi qo'shilsin.

---

#### P0-2. Telegraf v4 Webhook Rejimida `webhookReply: true` Barcha Loading Xabarlarini Buzadi (`index.js`)
- `index.js:76` da `new Telegraf(BOT_TOKEN, { telegram: { agent: telegramAgent } })` yaratilgan.
- Telegraf v4 da `telegram.webhookReply` standart holatda **`true`** bo'ladi.
- `USE_WEBHOOK=true` yoqilganda, har qanday handlerdagi birinchi `const msg = await ctx.reply("⏳ Yuklanmoqda...")` Telegram API'ga HTTP so'rov yubormaydi, balki webhook HTTP javobiga yozib **`true` (boolean)** qaytaradi (`Message` obyekti emas!).
- Natijada `msg.message_id` **`undefined`** bo'ladi va keyingi `ctx.telegram.editMessageText(ctx.chat.id, msg.message_id, ...)` hamda `deleteMessage` chaqiruvlari (`cmdAdmin`, `cmdHafta`, `onDocxFile`, `onEssayInput`, `cbBroadcastConfirm`, `startHandler`, `onAiTextInput`, `adminHandlers`) **barchasi ishlamay qoladi!**

**Yechim:** `index.js` da `new Telegraf(BOT_TOKEN, { telegram: { agent: telegramAgent, webhookReply: false } })` qilib qat'iy belgilash.

---

#### P0-3. `POST /api/admin/timetable/upload` Global `2mb` Limit Tufayli Bloklanadi (`index.js` + `src/api/admin.js`)
- `index.js:870` da `app.use(express.json({ limit: "2mb" }))` barcha route'lardan oldin ishlaydi.
- `src/api/admin.js:330` da `/timetable/upload` uchun `express.json({ limit: '12mb', inflate: true })` yozilgan, lekin so'rov u yerga yetib bormasdan `index.js` dagi `2mb` parser `413 Payload Too Large` bilan rad etadi (8.2 MB jadval yuklab bo'lmaydi!).

**Yechim:** `index.js` da global JSON parser `/api/admin/timetable/upload` yo'lini o'tkazib yuborsin:
```js
app.use((req, res, next) => {
  if (req.path === "/api/admin/timetable/upload") return next();
  return json2mb(req, res, next);
});
```

---

#### P0-4. BullMQ `batch-broadcast` da Telegram 429 Flood & Stalled Job Xavfi (`src/handlers/adminHandlers.js`, `src/jobs/workers.js`)
- `adminHandlers.js` 100 tadan foydalanuvchini bitta `batch-broadcast` job'iga joylaydi (`QUEUE_BATCH_SIZE = 100`).
- `workers.js` da `broadcastWorker` sozlamasi: `concurrency: 10`, `limiter: { max: 25, duration: 1000 }`, `lockDuration: 60000`.
- **Muammo:** BullMQ `limiter` joblar sonini (25 job/s) cheklaydi, job ichidagi Telegram xabarlarini emas! 10 ta parallel worker har biri 100 ta foydalanuvchiga **0ms kutishsiz** xabar yuborsa, sekundiga **150–250 ta** Telegram API so'rovi ketadi ➔ **Telegram 429 Flood Wait** va `lockDuration: 60s` tugab job'lar stalled/duplicate bo'lishi yuzaga keladi.
- Bundan tashqari, `smart-briefing` va `pre-end-bell` job'lari `sendDailyBriefingCard` / `sendPreEndBellAlert` ni chaqiradi — ular barcha xatolarni `catch` qilib `false` qaytaradi (re-throw qilmaydi), natijada vaqtinchalik 502/network xatosida BullMQ retry qilmaydi va `markUserSentInJob` noto'g'ri yoziladi.

**Yechim:**
- `batch-broadcast` paketini **20 ta foydalanuvchi** qilib, har bir `sendToUid` orasida `50ms` pacing qo'shish YOKI har bir foydalanuvchini alohida `send-broadcast-item` job sifatida `addBulk` qilish (shunda BullMQ'ning `limiter: { max: 25, duration: 1000 }` 100% aniq ishlaydi va `lockDuration` hech qachon tugamaydi!).
- `sendDailyBriefingCard` va `sendPreEndBellAlert` ga `{ throwOnTransientError: true }` opsiyasi qo'shib, 5xx / timeout / 429 xatolarda BullMQ retry ishlashini ta'minlash.
- `note-reminder` job'ida ham `isUserSentInJob` / `markUserSentInJob` idempotency qo'llash.

---

### 🟠 P1 — YUQORI (Xavfsizlik, Kvota va Funksional Xatolar)

#### P1-1. AI Global Kvota 2 Marta Hisoblanishi va 50 vs 500 Ziddiyati (`src/handlers/aiHandlers.js`, `src/services/aiRateLimiter.js`)
- `aiHandlers.js:201` da `aiService.analyzeEssay(text)` chaqiriladi (bu ichida `incrementAIUsage('analyzeEssay', true)` ➔ `recordGlobalUsage()` ni chaqiradi). Keyingi qatorda `aiHandlers.js:204` **yana** `incrementGlobalUsage()` ni chaqiradi! Har bir insho tahlili global kvotadan **2 ball** ayiradi, va xato bo'lganda ham ayirib qo'yadi.
- Bundan tashqari, `aiHandlers.js:18` `checkGlobalLimit({ maxDaily: 50, maxMonthly: 200 })` ni chaqiradi, `aiService.js` esa shu **bitta** `ai:quota:global:daily` kalitidan 500/1000 limit bilan foydalanadi. 50 ta test yaratilgach insho tahlili butunlay to'xtaydi.

#### P1-2. Docx Healer Bot Ichida AI User Quota & Prompt Injection Himoyasi Yo'q (`src/handlers/testCreation/docxImportFlow.js`, `src/services/aiDocxHealer.js`)
- Web widget (`widgetServer.js`) da `auto_heal_all` endi `aiRateLimiter.checkUserLimit()` bilan himoyalangan — a'lo!
- Ammo Telegram bot tugmasi (`cbFixAutoAll`) va native widget (`handleDocxWidgetQuery` -> `docx_heal_all`) da `aiRateLimiter.checkUserLimit()` va `recordUserUsage()` **hali qo'yilmagan**.
- `aiDocxHealer.js:378` dagi Gemini promptida `textsToFix` `<student_text>` bilan izolyatsiya qilinmagan (Prompt Injection).

#### P1-3. Note Reminder Xabarlarida `reply_markup` Ikkilangan (`src/services/smartScheduleDispatcher.js`)
- `smartScheduleDispatcher.js:133-160`: `getNoteActionsKeyboard(note.id)` `{ reply_markup: { inline_keyboard: [...] } }` qaytaradi, lekin kod uni `reply_markup: replyMarkup` deb ichma-ich berib yuborgan (`{ reply_markup: { reply_markup: { inline_keyboard: [...] } } }`). Natijada eslatma tugmalari ("✅ Bajarildi" / "⏳ Keyingi darsga surish") Telegram'da ko'rinmaydi yoki 400 xato beradi! `replyMarkup?.reply_markup` uzatilishi kerak.

#### P1-4. `onAiTestsText` da Rate-Limit Tekshiruv Tartibi (`src/handlers/aiTestsHandlers.js`)
- `onAiTestsText` da `recordAdminAIUsage(adminId)` `activeAdminAiUsers.has(adminId)` tekshiruvidan **oldin** chaqirilgan. Band bo'lgan so'rov rad etilsa ham admin kvotasi kamayib, 5 soniyalik cooldown yoqilib qoladi.

---

### 🟡 P2 — O'RTA (Tozalik, Resurs Gigiyenasi va Yakuniy Sayqallash)

1. **BullMQ External Redis Connections Shutdown (`src/jobs/queues.js`, `src/jobs/workers.js`, `index.js`):** `sharedQueueConn` va worker Redis ulanishlarini `gracefulShutdown` da aniq `.quit()` qilish.
2. **Admin & Widget API Rate Limiter Atomic Lua (`src/api/admin.js`, `src/widgets/widgetServer.js`):** `incr` + `pexpire` o'rniga `src/core/rateLimiter.js` dagi `RATE_LIMIT_LUA` ni qayta ishlatish.
3. **Admin UGC Delete Nomutanosibligi (`src/handlers/testCreation/wizardFlow.js`):** `cbDeleteTest` adminga ruxsat beradi, lekin `cbConfirmDelete` `deleteUserTest(testId, ctx.from.id)` chaqirib SQL `creator_id = $2` da 0 qator o'chiradi. Admin uchun `isAdmin(ctx.from.id)` bo'lsa `testData.creator_id` bilan o'chirish yoki faqat egasiga ruxsat berish kerak.
4. **Dead Import & Qoldiq ICU Chaquiruv:**
   - `adminHandlers.js`: ishlatilmaydigan `https`, `http`, `featureFlagAdminHandler` importlarini o'chirish.
   - `timetableCdnService.js`: ishlatilmaydigan `fs`, `path` importlarini o'chirish.
   - `edupageService.js:253`: `new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Tashkent' }))` o'rniga `getTashkentDate()` ishlatish.
5. **Rust Native Binary Rebuild Tekshiruvi:** `rust-core/src/lib.rs` va `indexer.rs` ga kiritilgan `mallopt` hamda bounded `rayon` pool o'zgarishlari ishlashi uchun Dockerfile / build bosqichida `quiz_rust_core.linux-x64-gnu.node` qayta build qilinishi shart (`configure_glibc_allocator()` ni `IndexFileTask` va `IndexBufferTask` boshida ham chaqirish foydali).
6. **`adminHandlers.js` (2191 qator) Modullashtirish (Ixtiyoriy):** Keyingi bosqichda `adminDashboard`, `adminUsers`, `adminBroadcast`, `adminTimetable` fayllariga bo'linsa Arxitektura 9.5/10 ga yetadi.