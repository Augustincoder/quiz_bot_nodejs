# 🔍 SENIOR TEXNIK AUDIT HISOBOTI — `quiz_bot_nodejs`

**Audit qamrovi:** 90 ta runtime fayl (43 195 qator kod: Node.js + Express + Telegraf + BullMQ + Socket.IO + PostgreSQL + Redis + Rust NAPI-RS Core)  
**Nishon muhit:** Northflank Free Tier — **512 MB RAM**, cheklangan shared vCPU, ephemeral disk, **0$ tashqi pullik xizmatlar**

---

## 1. Umumiy Baholash (10 ballik tizimda)

| Yo'nalish | Hozirgi baho | Maqsad (9.0–9.5) | Qisqacha Senior xulosa |
| :--- | :---: | :---: | :--- |
| **1. Tizim Arxitekturasi** | **7.5 / 10** | **9.2 / 10** | Rust NAPI-RS gibrid yadro, Repository qatlami, Feature Flags (Auto-Kill), CAS sessiyalar va Telegram Channel CDN juda kuchli. Lekin God-file'lar (1500–2100 qator), takroriy modullar (4 ta AI rate limiter, 2 ta Circuit Breaker) va BullMQ'ni chetlab o'tuvchi sikllar mavjud. |
| **2. Performance & 512MB RAM** | **7.1 / 10** | **9.4 / 10** | `--max-old-space-size=300`, `malloc_trim(0)`, Watchdog va `TTLMap` yaxshi o'ylangan. Biroq EduPage 8.2MB JSON'ning 2 marta parse/stringify qilinishi, Rust `rayon` thread-pool'ining cheklanmaganligi, `sharp` (libvips) ning doimiy yuklanishi va 6–8 ta Redis ulanishi 512MB limitida OOM xavfini saqlab qolmoqda. |
| **3. Xavfsizlik (Security)** | **6.4 / 10** | **9.3 / 10** | HMAC/AES-256-GCM kriptografiya, `timingSafeEqual`, Zod va parametrlangan SQL a'lo. Ammo **Cross-Widget Action Confusion**, UGC testlarda **IDOR** (`creator_id` tekshirilmagan), 30MB JSON / ZIP-bomb OOM DoS, wildcard CORS/CSP va Socket.IO rate-limit yo'qligi jiddiy zaifliklardir. |
| **4. Kengayishga Moslik (Scalability)** | **6.9 / 10** | **9.1 / 10** | Redis sessiyalar va BullMQ idempotency yaxshi asos. Ammo Long Polling (`drop_pending_updates: true`), Postgres Circuit Breaker'ning oddiy SQL xatolarda butun bazani yopib qo'yishi, in-memory holatlar (`aiServiceUsage`, `adminBroadcast`) va cron ichidagi bloklovchi sikllar kengayishga to'sqinlik qiladi. |
| **UMUMIY O'RTACHA BAHO** | **7.0 / 10** | **9.3 / 10** | *Production-ready poydevori juda kuchli, ammo quyidagi P0/P1 kamchiliklar bartaraf etilmaguncha yuqori yuklamada OOM yoki xavfsizlik insidenti xavfi bor.* |

---

## 2. Loyihaning Kuchli Tomonlari (Saqlab Qolish Shart)

1. **Gibrid Node.js + Rust NAPI-RS Core (`rust-core/`):** 2D jadval rasmlarini `tiny-skia` + `cosmic-text` orqali native tarzda chizish, `libc::malloc_trim(0)` bilan glibc arenalarini OS'ga qaytarish va `FEATURE_RUST_*` flaglar orqali xavfsiz JS fallback'ga ega bo'lish — 512MB konteyner uchun haqiqiy Senior darajadagi yechim.
2. **Telegram Channel CDN (`timetableCdnService.js`):** Pullik S3/Cloudflare R2 o'rniga Telegram kanal `file_id` keshini ishlatish — 0$ xarajat bilan sub-100ms tezlik beradi.
3. **Atomic CAS Session Write (`index.js`):** Redis Lua skript orqali sessiya ziddiyatlarini 1 RTT da hal qilish.
4. **Feature Flag Governance + Auto-Kill (`featureFlagService.js`):** Deterministik SHA-256 bucketing va xatolar oshganda funksiyani avtomatik `ADMIN_ONLY` ga tushirish mexanizmi.
5. **Surgical RAM Watchdog (`watchdogService.js`):** Quiz sessiyalariga tegmasdan faqat ikkilamchi keshlarni tozalashi va low-heap RSS holatida GC cooldown qo'llashi.

---

## 3. Aniqlangan Kamchiliklar Hisoboti (Ustuvorlik Bo'yicha)

### 🔴 P0 — KRITIK (Xavfsizlik zaifliklari va 512MB OOM / Downtime sabablari)

#### 1. Cross-Widget Action Confusion & AI Quota Bypass (`src/widgets/widgetServer.js`)
* **Muammo:** `executeQueryAction(verifiedToken, action, data)` funksiyasi `verifiedToken.type` ni umuman tekshirmaydi. Masalan, oddiy `podium` yoki `flashcard` vidjetidan olingan haqiqiy token orqali hujumchi `POST /widget/query` ga `action: "auto_heal_all"` yoki `action: "save_docx"` yubora oladi.
* **OOM va API zarari:**
  * `auto_heal_all` foydalanuvchi yuborgan ixtiyoriy `data.questions` massivini uzunlik chegarasisiz va `aiRateLimiter.checkUserLimit()` tekshiruvisiz Gemini API'ga yuboradi.
  * `save_docx` da Zod validatsiya va maksimal savollar/bayt limiti yo'q — katta JSON yuborib `tg_session:<userId>` va RAM'ni to'ldirish mumkin.
  * CORS `Access-Control-Allow-Origin: *` va CSP `unsafe-eval` hamda `frame-ancestors *` o'ta bo'sh qo'yilgan.

#### 2. UGC Testlarda IDOR (Boshqa foydalanuvchi faniga ruxsatsiz kirish) (`src/handlers/testCreation/wizardFlow.js`)
* **Muammo:**
  * `cbManageSubj` (`if (subject)` tarmog'ida) va `cbManageTest` funksiyalari `String(subject.creator_id) === String(ctx.from.id)` tekshiruvini bajarmaydi! Har qanday foydalanuvchi `manage_subj_<ID>` yoki `manage_test_<ID>` callback yuborib boshqa muallifning shaxsiy fan/blok ma'lumotlari va yashirin ulashish havolalarini qo'lga kirita oladi.
  * `cbCtExist` ham `creator_id` ni tekshirmaydi — begona foydalanuvchi `ct_exist_<victim_subject_id>` orqali boshqa odamning faniga o'z blokini qo'shib qo'ya oladi!

#### 3. PostgreSQL Circuit Breaker Oddiy SQL Xatolarida Butun Bazani Yopib Qo'yadi (`src/lib/postgres.js`)
* **Muammo:** `query()` va `withTransaction()` ichida har qanday `catch (err)` holatida `postgresBreaker.recordFailure(err)` chaqiriladi.
* **Ta'sir:** Agar 4 ta foydalanuvchi ketma-ket validatsiya/constraint xatosi (masalan, PostgreSQL kodlari `23505`, `22P02`, `23503`) yoki noto'g'ri JSON cast keltirib chiqarsa, `postgresBreaker` **OPEN** holatga o'tadi va **30 soniya davomida butun tizim uchun PostgreSQL'ni o'chirib qo'yadi** (Self-DoS). Breaker faqat tarmoq/ulanish/timeout xatolarida (`ECONNREFUSED`, `ETIMEDOUT`, `08*`, `57P*`, `53300`) ishlashi kerak.

#### 4. Rust `rayon` Global Thread Pool 512MB Konteynerda Cheklanmagan (`rust-core/src/indexer.rs`)
* **Muammo:** `rust-core` `rayon::prelude::*` (`par_iter`, `into_par_iter`) dan foydalanadi, lekin thread soni cheklanmagan. Northflank kabi shared Docker/Kubernetes hostlarida `std::thread::available_parallelism()` ko'pincha host mashinaning barcha yadrolarini (16–64 vCPU) ko'radi.
* **Ta'sir:** Rayon 16–64 ta OS thread yaratadi (har biri 2–8 MB stack), bu esa 0.5 vCPU / 512MB RAM konteynerda katta RSS o'sishi va kuchli CPU context-switching sekinlashishiga olib keladi. Thread soni qat'iy **2 ta** (`RAYON_NUM_THREADS=2` yoki `ThreadPoolBuilder::new().num_threads(2)`) bilan cheklanishi shart.

#### 5. EduPage 8.2 MB JSON Uchun V8 Heap'da 80–120 MB Peak Spike (`src/services/edupage/edupageClient.js`, `timetableIndexer.js`)
* **Muammo:** `httpPost` 8.2 MB javobni olib `JSON.parse` qiladi (V8 heap'da ~45–60 MB obyekt grafi). Keyin `timetableIndexer.js` uni qayta `JSON.stringify(raw)` qiladi (+8.2 MB), `Buffer.from(rawString)` qiladi (+8.2 MB), Rust'ga yuborishda `buffer.as_ref().to_vec()` (+8.2 MB) qilib nusxalaydi, va bir vaqtda `saveTimetableCacheAtomically(raw)` yana `JSON.stringify(raw)` (+8.2 MB) chaqiradi!
* **Ta'sir:** Har 10 daqiqalik deep-check paytida 512MB konteynerda 100+ MB qisqa muddatli xotira sakrashi (spike) sodir bo'ladi — agar bu paytda rasm renderi yoki broadcast ketayotgan bo'lsa, **OOM Kill (Exit 137)** yuz beradi.

#### 6. 30 MB HTTP Body va Chegarasiz Fayl Yuklash (OOM DoS) (`src/api/admin.js`, `src/handlers/adminHandlers.js`, `docxImportFlow.js`)
* **Muammo:**
  * `POST /api/admin/timetable/upload` da `express.json({ limit: '30mb' })` qo'yilgan — 30 MB JSON'ni V8 da parse qilish ~180 MB RAM yeydi.
  * `adminHandlers.js` -> `handleTimetableDocumentIngest`: Telegram'dan kelayotgan faylni `res.on('data', chunk => data += chunk)` orqali hajm va timeout cheklovisiz RAM string'ga yig'adi.
  * `MAX_DOCX_SIZE = 20MB` (admin) va `2MB` (user) `.docx` fayllar ZIP arxiv bo'lib, `mammoth` ZIP-bomb (masalan, 1MB arxiv ichida 500MB XML) dan himoyalanmagan.

---

### 🟠 P1 — YUQORI (Performance, Barqarorlik va Scalability to'siqlari)

#### 7. `sharp` (libvips) Eager Yuklanishi va `RenderSemaphore(2)` (`index.js`, `src/services/imageService.js`)
* **Muammo:** `index.js` ning 13-qatorida `const sharp = require("sharp")` doimiy yuklanadi. Bu `FEATURE_RUST_IMAGE` yoqilgan paytda ham libvips C++ kutubxonalari uchun **~30–45 MB RSS** ni doimiy band qilib turadi.
* **Muammo 2:** `RenderSemaphore(2)` bir vaqtda 2 ta 1080p rasmni render qilishga ruxsat beradi. 512MB RAMda 2 ta parallel Pixmap + PNG buffer + sharp pipeline ~60–80MB off-heap sakrash beradi. Concurrency **1** bo'lishi kerak.

#### 8. Cron va Admin Broadcast BullMQ'ni Chetlab O'tmoqda (`scheduleWatcherService.js`, `adminHandlers.js`)
* **Muammo:**
  * `runSmartScheduleIntervalTick()` barcha `subscribers` ustidan bitta `for` siklida aylanib, to'g'ridan-to'g'ri `await sendDailyBriefingCard` + `await sleep(40ms)` qiladi. 3000 ta talaba bo'lsa, 07:00 dagi sikl **7–10 daqiqa** davom etadi va `isIntervalTickRunning = true` qulfi tufayli 5-daqiqalik qo'ng'iroq hamda 20-daqiqalik eslatmalar o'tkazib yuboriladi!
  * `adminHandlers.js` -> `cbBroadcastConfirm()` ham BullMQ'ga tashlash o'rniga handler ichida `for` sikli yuritadi — server restart bo'lsa xabar yarim yo'lda to'xtaydi.

#### 9. Redis Rate Limiter'da "Abadiy Blok" Xatosi (`src/core/rateLimiter.js`)
* **Muammo:** `redisConnection.multi().incr(key).pexpire(key, WINDOW_MS).exec()` har bir so'rovda `PEXPIRE` ni qayta 1000ms ga uzaytiradi. Tez bosgan foydalanuvchi har 600ms da bossa, kalit hech qachon tugamaydi va uzoq vaqt bloklanib qoladi. Faqat `current === 1` bo'lganda `PEXPIRE` qo'yuvchi Lua skript kerak.

#### 10. 4 ta Tarqoq AI Rate Limiter & Restartda Nolga Tushuvchi Limitlar
* **Muammo:** AI limitlari 4 ta faylga sochilib ketgan: `aiRateLimiter.js` (Redis), `aiService.js` (in-memory `aiServiceUsage`), `aiHandlers.js` (in-memory `dailyUsage`/`monthlyUsage`), `aiTestsHandlers.js` (in-memory `adminAIUsage`). Konteyner har restart bo'lganda kunlik/oylik Gemini kvotalari 0 ga tushadi.

#### 11. Redis Ulanishlari va PostgreSQL Pool Ortiqchaligi (`redisService.js`, `queues.js`, `workers.js`, `postgres.js`)
* **Muammo:** `postgres.js` default `max: 20` (512MB konteyner va Free Postgres uchun juda katta — 8–10 yetarli). BullMQ `broadcastQueue` va `quizTimerQueue` har biri alohida `createWorkerConnection()` ochmoqda (jami 6–8 ta Redis TCP/TLS ulanishi). Ikkala `Queue` bitta umumiy connection'ni bo'lishishi mumkin.

#### 12. Long Polling va Zero-Downtime Deploy Ziddiyati (`index.js`)
* **Muammo:** `bot.telegram.deleteWebhook({ drop_pending_updates: true })` + `bot.launch()` Northflank'dagi rolling deploy paytida 2 ta instansiya to'qnashuviga (`409 Conflict`) va deploy paytida kelgan foydalanuvchi xabarlarining yo'qolib ketishiga olib keladi. Express HTTPS server allaqachon mavjud — **Webhook rejimi** (secret token bilan) ideal yechim.

#### 13. Socket.IO DoS Himoyasi Yo'q (`src/socket/index.js`)
* **Muammo:** Autentifikatsiyadan o'tgan bitta foydalanuvchi 1 soniyada 100 marta `room:create` yuborib `MAX_ROOMS = 100` limitini to'ldirib qo'ya oladi (multiplayer DoS). Har bir `userId` uchun maksimal 1–2 ta faol xona va per-socket event rate limiter yo'q.

---

### 🟡 P2 — O'RTA (Xotira gigiyenasi, Kod sifati va Kichik buglar)

14. **`errorReporterService.js` — Chegaralanmagan `_dedupCache`:** `new Map()` da `maxSize` yo'q; noyob xabarli xatolar oqimida xotira va taymerlar o'sadi (200 ta slotlik `TTLMap` yoki cap kerak).
15. **`scheduleService.js` — `imageMemoryCache` (15 ta PNG = ~30MB RAM):** Telegram CDN `file_id` faol bo'lganda 15 ta 1080p PNG buferini RAMda saqlash ortiqcha (`maxSize: 3` va 3 daqiqa TTL yetarli).
16. **4 marta yuklanayotgan `groups.json`:** `groupNormalizer.js`, `imageService.js`, `profileHandler.js`, `timetableCdnService.js` fayllari alohida `groups.json` o'qiydi va xotirada nusxa saqlaydi. Yagona `groupNormalizer` manbasi ishlatilishi kerak.
17. **Takroriy `bot.command` va `bot.action` ro'yxatga olishlar:** `index.js` da `/start`, `/profile`, `/schedule`, `/settings`, `/donate`, `/flags`, `/beta_*` qayta ro'yxatdan o'tkazilgan; `flags_dash` ikki joyda (`adminHandlers.js` va `featureFlagAdminHandler.js`), `ignore` 4 joyda ro'yxatdan o'tgan.
18. **`telegram.getMe()` har safar tarmoqqa murojaat qiladi:** `coreQuiz.js`, `quizGame.js`, `startHandler.js`, `wizardFlow.js` har safar `await telegram.getMe()` chaqiradi (`ctx.botInfo?.username` yoki startup'da 1 marta keshlash o'rniga).
19. **`getTashkentDate()` ICU Overhead (`src/core/utils.js`):** Har chaqiruvda `toLocaleString('en-US', { timeZone: 'Asia/Tashkent' })` chaqirish sekin. O'zbekistonda DST yo'q (doimiy `UTC+5`), shu sababli sof arifmetika (`Date.now() + 5 * 3600_000` + `getUTC*`) 100x tezroq va xotira sarflamaydi.
20. **`manuallyIngestTimetable()` Redis'ga siqilmagan 8.2MB yozadi (`timetableIndexer.js`):** `getOrFetchIndexedData` gzip qilib yozadi, lekin `manuallyIngestTimetable` to'g'ridan-to'g'ri `JSON.stringify(raw)` yozadi.
21. **Winston File Transports (`src/core/logger.js`):** Ephemeral diskka 100 MB gacha log yozish Northflank'da foydasiz (stdout avtomatik yig'iladi). `ENABLE_FILE_LOGS=true` bo'lsagina fayl transporti yoqilishi kerak.
22. **PostgreSQL SSL default (`src/lib/postgres.js`) va `initData` query param (`src/api/admin.js`):** `initData` faqat HTTP headerda (`x-telegram-init-data`) qabul qilinishi, `DB_SSL_REJECT_UNAUTHORIZED` esa aniq ogohlantirish bilan boshqarilishi kerak.
23. **Dead/Legacy fayllar va paketlar:** `package.json` dagi `@sentry/profiling-node` (ishlatilmaydi), `src/core/storage.js` (eski `users_stats.json` fallback qoldig'i), `compute_hashes_batch_json` dagi katta JSON roundtrip.
24. **UncaughtException hard exit timer (`index.js`):** `process.on('uncaughtException')` ichida `await errorReporter.report()` osilib qolsa jarayon o'chmay qoladi — 3 soniyalik majburiy `setTimeout(() => process.exit(1), 3000).unref()` kerak.

---

## 4. 9.0–9.5 / 10 Darajaga Ko'tarish Yo'l Xaritasi (512 MB RAM & 0$ Pullik Xizmatlar)

Quyidagi 4 bosqichni bajargandan so'ng tizim Northflank Free 512 MB konteynerida barqaror **180–260 MB RSS** (hozirgi 320–420+ MB spike o'rniga) atrofida ishlaydi va enterprise-darajadagi xavfsizlik/barqarorlikka chiqadi:

### Bosqich 1 — Xavfsizlikni Qattiqlashtirish (6.4 ➔ 9.3)
- [ ] `widgetServer.js`: `verifiedToken.type` bo'yicha qat'iy Action ACL (`podium` -> faqat `my_analysis`, `flashcard` -> `card_action`, `docxHealer` -> `fix_option`/`auto_heal_all`/`save_docx`/`delete_question`).
- [ ] `widgetServer.js`: `save_docx` va `auto_heal_all` uchun Zod schema + max 50 savol chegarasi + `aiRateLimiter.checkUserLimit()` ulash.
- [ ] `widgetServer.js`: CORS'ni faqat `APP_URL` / Telegram originlariga cheklash, CSP dan `unsafe-eval` ni olib tashlash, `frame-ancestors https://web.telegram.org https://*.telegram.org` qilish.
- [ ] `wizardFlow.js`: `cbManageSubj`, `cbManageTest`, `cbCtExist` ga qat'iy `creator_id === ctx.from.id` (yoki `isAdmin`) tekshiruvini qo'shish.
- [ ] `api/admin.js` & `adminHandlers.js`: `initData` ni `req.query` dan olib tashlash, `/timetable/upload` limitini `12mb` ga tushirish (yoki gzip `Content-Encoding` qabul qilish), `handleTimetableDocumentIngest` ga 15MB va 20s timeout qo'yish, `.docx` fayllar uchun ZIP decompression ratio tekshiruvi (max 15MB uncompressed XML).
- [ ] `socket/index.js`: Per-socket rate limiter (10 event / 5s) va 1 foydalanuvchiga max 1 faol xona limiti.
- [ ] `aiService.js`: Foydalanuvchi matnini XML taglar (`<student_input>...</student_input>`) bilan izolyatsiya qilish (Prompt Injection himoyasi).

### Bosqich 2 — 512 MB RAM Optimallashtirish & Rust/Node Barqarorligi (7.1 ➔ 9.4)
- [ ] `rust-core/src/lib.rs` & `indexer.rs`: Rayon uchun max **2 thread** (`OnceLock<rayon::ThreadPool>` bilan `num_threads(2)`).
- [ ] `edupageClient.js` & `timetableIndexer.js`: `httpPostRaw()` qo'shish — 8.2MB raw `Buffer` ni V8'da `JSON.parse`/`JSON.stringify` qilmasdan to'g'ridan-to'g'ri MD5 hash, diskka yozish, gzip Redis va Rust `indexTimetableFromBuffer` (yoki `indexTimetableFromFile`) ga uzatish. **Natija: -90 MB peak RAM!**
- [ ] `index.js` & `imageService.js`: `sharp` ni lazy-require qilish (faqat Rust renderer mavjud bo'lmaganda yoki fallback'da yuklansin) va `RenderSemaphore(1)` qilish. **Natija: -35–45 MB baseline RSS!**
- [ ] `scheduleService.js`: `imageMemoryCache` ni max `3` ta rasm / `3 min` TTL ga tushirish (CDN yoqilganda RAM bufer saqlamaslik). **Natija: -20–25 MB RSS!**
- [ ] `package.json`: Ishlatilmayotgan `@sentry/profiling-node` ni o'chirish.
- [ ] `logger.js`: `File` transportini faqat `process.env.ENABLE_FILE_LOGS === 'true'` bo'lganda yoqish.
- [ ] `postgres.js` & `queues.js`: Postgres `DB_POOL_MAX` defaultini `8` ga tushirish; BullMQ `Queue` lar bitta umumiy Redis ulanishini bo'lishishi.

### Bosqich 3 — Ishonchlilik & Scalability (6.9 ➔ 9.1)
- [ ] `postgres.js`: `isTransientPgError(err)` filtri — Circuit Breaker faqat tarmoq/ulanish/timeout xatolarida ochilsin, SQL/constraint xatolarida emas.
- [ ] `index.js`: `USE_WEBHOOK=true` (yoki `NODE_ENV=production && APP_URL`) bo'lganda Express orqali Telegram Webhook (`secretToken` bilan, `drop_pending_updates: false`) rejimiga o'tish; local dev'da long polling qolsin.
- [ ] `scheduleWatcherService.js` & `adminHandlers.js`: Smart Schedule ertalabki/kechki/5-daq xabarlarini hamda Admin Broadcast'ni `broadcastQueue.addBulk()` orqali BullMQ'ga topshirish (cron loop'ni 100% non-blocking qilish).
- [ ] `rateLimiter.js`: Atomic Lua skript (`INCR` + faqat `current == 1` da `PEXPIRE`) — abadiy blok xatosini tuzatish.
- [ ] `aiRateLimiter.js`: Barcha global (daily/monthly), per-function va admin AI limitlarini yagona Redis-backed `aiRateLimiter.js` ga birlashtirish (`aiHandlers.js`, `aiTestsHandlers.js`, `aiService.js` dagi in-memory dublikatlarni o'chirish).
- [ ] `errorReporterService.js`: `_dedupCache` ni max 200 elementga cheklash.

### Bosqich 4 — Arxitektura Tozaligi & Observability (7.5 ➔ 9.2)
- [ ] **Yagona Konstantalar Markazi (`src/config/constants.js`):** `PERIOD_TIMINGS`, `DAY_NAMES`, `BOT_USERNAME` (startup'da 1 marta `getMe()` keshlangan) ni bir joyga yig'ish.
- [ ] **God-file'larni bo'lish:**
  * `scheduleWatcherService.js` ➔ `scheduleDiffEngine.js` + `scheduleWatcherService.js` + `smartScheduleDispatcher.js`
  * `adminHandlers.js` ➔ `adminDashboard.js` + `adminUsers.js` + `adminBroadcast.js` + `adminTests.js`
- [ ] **Duplikat ro'yxatlarni tozalash:** `index.js` dagi takroriy `bot.command` va handlerlardagi takroriy `ignore`/`flags_dash` action'larni yagona joyga keltirish.
- [ ] **Yagona `groups.json` registry:** Barcha modullar `groupNormalizer.getAllCanonicalGroups()` dan o'qisin.
- [ ] **`/health` + `/metrics` (admin-only):** `/health` faqat `{ status: "ok" }` qaytarsin (Northflank probe uchun); `/api/admin/diagnostics` esa heap, RSS, external, PG pool, Redis status, BullMQ waiting/failed va Rust Core metrikalarini qaytarsin.