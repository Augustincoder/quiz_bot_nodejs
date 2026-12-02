# 🦀 Loyihada Rust Texnologiyasini Qo‘llash: Yangilangan Arxitektura Tahlili va Amaliy Yo‘l Xaritasi

**Loyiha:** `quiz_bot_nodejs` (Talabalar Imtihon Trenajyori va Smart Dars Jadvali Tizimi)  
**Maqsad:** Northflank Free Tier (**512 MB RAM**, **2 ta bepul servis sloti**: 1-App Konteyner + 2-PostgreSQL) cheklovlari ichida OOM xavfini bartaraf etish, botning javob berish tezligini oshirish va tizimni barqaror kengaytirish.

---

## 1. Muammoning Asl Manbasi (Kod Bazasidagi Real Holat)

Hozirgi tizim Node.js (`Telegraf`, `Express`, `Socket.IO`, `BullMQ`, `PostgreSQL`, `Redis`, `Gemini AI`) asosida qurilgan bo‘lib, `Dockerfile` da `NODE_OPTIONS="--expose-gc --max-old-space-size=300"` va `watchdogService.js` da `RSS 360 MB` / `External 40 MB` himoya chegaralari qo‘yilgan.

Resurs va kechikish yuklamasining ~85% qismi atigi ikkita quyi tizimga to‘g‘ri keladi:
1. **Haftalik dars jadvali rasmini generatsiya qilish (`src/services/imageService.js`):**
   - `sharp` (`libvips` + `librsvg`) kutubxonasi allaqachon C++ da ishlaydi, ammo katta kanvas (~3000px+ kenglik) va `glibc` off-heap xotira arenalari `RSS` ning tez o‘sishiga olib keladi (`RenderSemaphore(2)` bilan cheklangan).
2. **EduPage JSON tahlili va diffing (`src/services/edupage/timetableIndexer.js`, `scheduleWatcherService.js`):**
   - Katta hajmli (~8 MB raw JSON, gzip ~570 KB) EduPage ma’lumotlarini `JSON.parse`, 1 300+ guruhni indekslash va avvalgi jadval bilan taqqoslash Node.js ning bitta event-loop oqimida bajarilgani uchun qisqa qotishlar va V8 GC bosimini keltirib chiqaradi.
   - *Eslatma:* Bo‘sh xonalarni aniqlash alohida og‘ir muammo emas — u allaqachon indekslangan jadval ustidagi tezkor xotira filtratsiyasi bo‘lib, faqat umumiy indeks/diff engine tarkibida Rust’ga o‘tkazilishi mantiqiy.

---

## 2. Oldingi Rejadagi 5 ta Kamchilik va Ularning Optimal Yechimlari

Dastlabki gibrid g‘oya (100% Rust rewrite’dan voz kechib, faqat og‘ir 15% modulni Rust’ga o‘tkazish) strategik jihatdan to‘g‘ri, biroq amalga oshirishdagi quyidagi 5 ta nozik nuqta tuzatilishi shart:

| # | Oldingi rejadagi kamchilik / xavf | Muammo nimada? | Optimal Senior Yechim |
| :--- | :--- | :--- | :--- |
| **1** | `entrypoint.sh` da `./rust_engine &` fonda ishga tushirish | Rust jarayoni panic yoki OOM bilan o‘lsa ham Node tirik qoladi, `/health` `200 OK` qaytaraveradi va Northflank konteynerni restart qilmaydi; jadval funksiyasi jimgina ishlamay qoladi. | **`NAPI-RS` (`.node` native modul)** dan foydalanish (bitta jarayon, port va supervisor shart emas) **yoki** Node ichidan `child_process.spawn` + auto-restart + `gracefulShutdown` nazorati. |
| **2** | `node:20-alpine` (`musl`) obraziga ko‘chish rejasi | Joriy loyiha `node:22-bookworm-slim` (`glibc`), `fontconfig` va `@sentry/profiling-node` native paketlariga tayangan. Alpine (`musl`) da native prebuilt binary’lar va shrift topish muammosi chiqadi. | **`node:22-bookworm-slim` (`glibc`)** bazasida qolish va Rust binary/addon’ni ham Debian Bookworm muhitida yig‘ish. |
| **3** | 8 MB EduPage JSON’ni `localhost` HTTP orqali Axum’ga yuborish | Node 8 MB JSON’ni `stringify` qilib HTTP POST yuborsa, Node V8 heap’da ham, Rust RAM’da ham bir vaqtda nusxa turadi; V8 GC yuklamasi saqlanib qoladi. | Rust to‘g‘ridan-to‘g‘ri **`timetable_cache.json` fayl yo‘li / gzip baytlari**ni o‘qisin (yoki `NAPI-RS` zero-copy `Buffer`), Node’ga esa faqat kichik diff natijasini qaytarsin. |
| **4** | `resvg` orqali 3000px SVG -> PNG ni "5–10 ms" deb kutish | 3000×2100 px (~25 MB RGBA) SVG XML ni `resvg` bilan rasterizatsiya qilish Free Tier vCPU’da **60–200 ms** oladi — `sharp` (`libvips`) dan keskin tez bo‘lmaydi. | 1) **1080p (`1920px` baza)** ga o‘lchamni tushirish (~58% kam piksel); 2) Rust bosqichida SVG’siz to‘g‘ridan-to‘g‘ri **`tiny-skia` + `cosmic-text`** 2D renderer yozish (~15–40 ms). |
| **5** | Northflank Free Tier Docker build ichida `cargo build --release` | `resvg`, `tiny-skia`, `tokio`, `serde` ni compile qilish 1.5–2+ GB RAM talab qiladi — bepul build konteyner OOM yoki timeout bilan to‘xtab qolishi mumkin. | Rust binary / `.node` addon’ni **GitHub Actions** da (7–16 GB RAM bepul runnerlarda) compile qilib, Docker image’ga tayyor artifact sifatida `COPY` qilish. |

---

## 3. Yakuniy Tavsiya Etilgan Arxitektura: `NAPI-RS` (Asosiy) vs `Node-Supervised Sidecar` (Muqobil)

### A. Tavsiya №1 — `NAPI-RS` Native Addon (`.node`) — *Eng kam RAM va nol tarmoq xarajati*

```text
+-------------------------------------------------------------------+
|  Northflank 1-Servis Konteyneri (node:22-bookworm-slim, 512 MB)   |
|                                                                   |
|  [ Node.js Main Thread ]                                          |
|   Telegraf, Express, Socket.IO, AI, BullMQ, Sessions              |
|          |                                                        |
|          |  libuv AsyncTask (non-blocking, zero-copy Buffer)      |
|          v                                                        |
|  [ quiz_rust_core.linux-x64-gnu.node (NAPI-RS) ]                  |
|   1. tiny-skia + cosmic-text -> 1080p PNG Buffer (~15-40 ms)      |
|   2. serde_json + rayon -> EduPage Parse, Diff & Bo'sh Xonalar    |
+-------------------------------------------------------------------+
         |
         +--> Northflank 2-Servis: PostgreSQL (+ tashqi Redis)
```

**Afzalliklari:**
- Alohida HTTP server (`axum`), TCP port (`4000`), JSON serializatsiya va ikkinchi jarayon supervisor’i kerak emas;
- PNG baytlari va xom gzip ma’lumotlari **`Buffer` sifatida nusxalanmasdan** (zero-copy) Node’ga qaytadi;
- `napi-rs` ning `AsyncTask` mexanizmi og‘ir hisobni libuv threadpool’da bajaradi — Telegram bot event-loop’i 100% erkin qoladi;
- `sharp` bog‘liqligi `package.json` dan olib tashlanganda umumiy container RAM iste’moli **~75–120 MB** atrofida barqarorlashadi.

### B. Muqobil Variant — Node-Supervised `Axum` / `stdin-stdout` Worker
Agar `NAPI-RS` binding yozish o‘rniga mustaqil Rust HTTP/IPC servisini afzal ko‘rsangiz:
1. `./rust_engine &` ni shell skriptda **qoldirmang**;
2. `index.js` da `child_process.spawn('./rust_engine')` orqali ishga tushiring, `exit` hodisasida backoff bilan qayta ko‘taring va `gracefulShutdown` da `SIGTERM` bilan yoping;
3. `/diff` endpointiga 8 MB JSON POST qilmang — fayl yo‘li (`data/timetable_cache.json`) yoki URL/gzip yuboring.

---

## 4. Bosqichma-Bosqich Amalga Oshirish Yo‘l Xaritasi

### 0-Bosqich (Hozirgi Optimizatsiya — Nol Xarajat)
- `src/services/imageService.js` da rasm o‘lchamlarini **1080p (`1920px` baza)** darajasiga tushirish (2970–4550px dan 1920–2950px ga, piksel soni ~58% ga kamayadi; telefon ekranida matnlar aniq va tiniq ko‘rinadi).

### 1-Bosqich — Node.js `worker_threads` bilan Event-Loop Izolyatsiyasi
- `timetableIndexer.js` dagi katta JSON parse va `scheduleWatcherService.js` dagi guruh diffing operatsiyalarini Node.js `worker_threads` ga chiqarish. Bu Rust qo‘shilguncha ham bot qotishini darhol bartaraf etadi.

### 2-Bosqich — `rust_core` (`NAPI-RS`) Moduli + GitHub Actions Build
1. `rust-core/` papkasida `napi-rs` crate yaratish (`tiny-skia`, `cosmic-text`, `png`, `serde_json`, `rayon`, `flate2`).
2. `assets/fonts/` shriftlarini binary ichiga `include_bytes!` bilan joylash (shunda konteynerda shrift topish muammosi ham yo‘qoladi).
3. GitHub Actions workflow orqali `linux-x64-gnu` uchun `.node` faylni compile qilib artifact/release’ga joylash va `Dockerfile` da tayyor `.node` ni nusxalash.
4. Node.js da `imageService.js` va `timetableIndexer.js` ni feature flag (`FEATURE_RUST_CORE`) orqali bosqichma-bosqich almashtirish (`sharp` fallback’i bilan xavfsiz migratsiya).

### 3-Bosqich — Katta Yuklama (50 000+ Foydalanuvchi)
- Bu bosqichda bot handlerlarini Rust’ga ko‘chirish emas, balki **PostgreSQL connection pool**, **Telegram 30 msg/sec limiti** va **Redis + BullMQ workerlarini alohida instansga ajratish (horizontal scaling)** asosiy samarani beradi.
