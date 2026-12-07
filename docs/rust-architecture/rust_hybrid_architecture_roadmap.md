# 🦀 AI Agent Execution Roadmap: `quiz_bot_nodejs` + Rust (`NAPI-RS`) Hybrid Architecture

**Maqsad:** Northflank Free Tier (**512 MB RAM**, `node:22-bookworm-slim` / `glibc`) cheklovlari ichida OOM (`SIGKILL 137`) xavfini bartaraf etish, EduPage JSON indekslash/diffing hamda haftalik dars jadvali rasmlarini generatsiya qilishni **NAPI-RS** native moduliga (`rust-core`) o‘tkazish.

**Ushbu hujjat kim uchun:** Avtonom AI Coding Agent (Cursor, Windsurf, Claude Code, Copilot Workspace va b.) uchun qat’iy bajarish protokoli. Har bir bosqichda aniq fayl yo‘llari, shartnomalar (contracts), tekshiruv testlari va **Definition of Done (DoD)** mezonlari belgilangan.

---

## 🚨 0. AI AGENT UCHUN QAT’IY QOIDALAR (NON-NEGOTIABLE GUARDRAILS)

Har qanday kod yozishdan oldin quyidagi 8 ta qoidaga 100% rioya qilinishi shart:

1. **Baza obrazi (`glibc`):** `Dockerfile` har doim `node:22-bookworm-slim` (`glibc`) bazasida qoladi. **HECH QACHON** `node:alpine` (`musl`) ga o‘tmang (`@sentry/profiling-node`, `fontconfig` va prebuilt binary’lar buziladi).
2. **Northflank ichida `cargo build` TAQIQLANGAN:** Northflank Free Tier build konteynerida Rust compile qilish OOM beradi. `.node` binary **faqat GitHub Actions** da (`x86_64-unknown-linux-gnu`) yig‘iladi va Docker image’ga tayyor fayl sifatida `COPY` qilinadi.
3. **Zero Panic across FFI:** Rust kodida `.unwrap()` va `.expect()` (faqat `include_bytes!` va compile-time konstantalar bundan mustasno) ishlatish **taqiqlanadi**. Barcha xatolar `napi::Result<T>` (`Err(Error::from_reason(...))`) orqali JS ga xavfsiz qaytarilishi shart.
4. **Event-Loop ni bloklamaslik:** 5 ms dan uzoq davom etadigan har qanday Rust funksiyasi `#[napi]` da **`AsyncTask`** (libuv threadpool) orqali asinxron (`Promise`) qilib eksport qilinishi shart.
5. **8 MB JSON ni JS string sifatida Rust’ga uzatmaslik:** Rust’ga faqat **fayl yo‘li** (`data/timetable_cache.json`) yoki **xom `Buffer` (gzip/json bytes)** uzatiladi.
6. **100% Backward Compatibility & Fallback:** Mavjud `npm test` (46+ test skriptlari) barcha bosqichlarda 100% yashil (`exit code 0`) qolishi shart. Rust moduli yuklanmasa yoki xato bersa, tizim avtomatik ravishda mavjud JS/`sharp` implementatsiyasiga qaytishi (graceful fallback) va `featureFlagService.recordFeatureError()` ni chaqirishi shart.
7. **Hash Parity (SHA-256):** Rust’da hisoblangan `schedule_hash` qiymati `src/services/scheduleWatcherService.js` dagi `computeScheduleHash()` bilan baytma-bayt **bir xil** bo‘lishi shart (aks holda PostgreSQL `timetable_cache` va Redis keshlari keraksiz ravishda bekor qilinadi).
8. **Faqat bitta bosqichni yakunlab keyingisiga o‘tish:** Joriy bosqichning **Verification** buyruqlari muvaffaqiyatli o‘tmaguncha keyingi bosqichni boshlamang.

---

## 📋 BOSQICH 0: Baseline, Benchmark va Parity Fixture’lar

**Maqsad:** Hozirgi tizimning ishlash ko‘rsatkichlarini qayd etish va Rust bilan solishtirish uchun etalon test ma’lumotlarini yaratish.

### Vazifalar:
1. Mavjud testlar to‘liq o‘tayotganini tasdiqlang:
   ```bash
   npm test
   ```
2. `scripts/benchmark_baseline.js` skriptini yarating:
   - `data/timetable_cache.json` faylini o‘qib, `timetableIndexer.buildIndexedDatabase()` ning vaqti (ms) va `process.memoryUsage()` (RSS, heapUsed, external) ni o‘lchang.
   - 3 ta mavzu (`dark`, `light`, `vibrant`) uchun `imageService.generateScheduleImage()` ning o‘rtacha vaqti (ms) va PNG hajmini (KB) o‘lchang.
   - `scheduleWatcherService.computeScheduleHash()` va `diffGroupSchedules()` natijalarini 5 ta real guruh uchun JSON fixture (`tests/fixtures/rust_parity_fixture.json`) sifatida saqlang.
3. `src/services/imageService.js` da o‘lchamlar allaqachon 1080p (`DAY_W = 150`, `TITLE_H = 128`, `HDR_H = 124`, `CELL_H = 220`, `TARGET_MIN_CELL_W = 350`) ekanligini tasdiqlang (o‘zgartirmang, Rust renderer aynan shu geometriyadan foydalanadi).

### ✅ DoD (Bosqich 0):
- [ ] `npm test` 100% muvaffaqiyatli o‘tadi.
- [ ] `scripts/benchmark_baseline.js` ishlaydi va baseline raqamlarini (ms, MB) chop etadi.
- [ ] `tests/fixtures/rust_parity_fixture.json` yaratilgan.

---

## 📋 BOSQICH 1: Node.js `worker_threads` bilan Event-Loop Izolyatsiyasi

**Maqsad:** Rust moduli tayyor bo‘lgunga qadar (va Rust o‘chiq bo‘lgan fallback rejimida) `JSON.parse` va `buildIndexedDatabase` Telegram botning asosiy event-loop’ini qotirmasligini ta’minlash.

### Vazifalar:
1. `src/workers/timetableIndexWorker.js` yarating:
   - `workerData` orqali fayl yo‘li (`diskPath`) yoki `rawBuffer` (gzip/utf8) qabul qiladi.
   - `JSON.parse` va `buildIndexedDatabase` ni worker ichida bajaradi.
   - Natijani (`classesById`, `classesByName`, `classNamesList`, `schedulesByClassId`, `buildingsByClassId`, `emptyRoomsMatrix`, `_cardCount`, `_classCount`, `_lessonCount`) `parentPort.postMessage()` orqali qaytaradi.
2. `src/services/edupage/timetableIndexer.js` ni yangilang:
   - `buildIndexedDatabaseAsync(rawOrPath, defaultNum)` funksiyasini qo‘shing (worker_threads ishlatadi, 15s timeout bilan, xato bo‘lsa sinxron `buildIndexedDatabase` ga fallback qiladi).
   - `getOrFetchIndexedData` ichida katta payloadlarni `buildIndexedDatabaseAsync` orqali qayta ishlang.
   - `getCachedIndexedDatabaseSync()` ni o‘zgartirmang (u sinxron chaqiruvlar uchun saqlanib qoladi).

### ✅ DoD (Bosqich 1):
- [ ] `scripts/test_worker_indexer.js` yozilgan va worker natijasi sinxron `buildIndexedDatabase` natijasi bilan 100% bir xil ekanini tasdiqlaydi.
- [ ] `npm test` 100% yashil.

---

## 📋 BOSQICH 2: `rust-core` (`NAPI-RS`) Scaffolding va Xavfsiz JS Bridge

**Maqsad:** Rust crate tuzilmasini yaratish, Feature Flag’larni ro‘yxatdan o‘tkazish va Node.js <-> Rust ko‘prigini (bridge) qurish.

### 2.1. Feature Flag’larni ro‘yxatdan o‘tkazish
`src/services/featureFlagService.js` faylidagi `KNOWN_CORE_FEATURES` obyektiga quyidagi 2 ta flagni qo‘shing (default holati `STATES.ADMIN_ONLY`):
- `FEATURE_RUST_INDEXER`: `"Rust NAPI-RS EduPage Indexer & Diff Engine"`
- `FEATURE_RUST_IMAGE`: `"Rust NAPI-RS 2D Timetable Renderer (tiny-skia)"`

### 2.2. `rust-core/` Crate tuzilmasi
Loyiha ildizida `rust-core/` papkasini yarating:

```text
rust-core/
├── Cargo.toml
├── build.rs
├── package.json
└── src/
    ├── lib.rs            # NAPI-RS exports (faqat entrypoint)
    ├── models.rs         # Serde struct'lar (EduPage JSON & Diff)
    ├── normalizer.rs     # Cyrillic transliteration, normalizeGroupName, parseRoomLocation
    ├── indexer.rs        # EduPage parse, index, emptyRoomsMatrix, SHA-256 hash
    ├── differ.rs         # Semantic diffGroupSchedules
    └── renderer/
        ├── mod.rs        # 2D canvas orchestration (tiny-skia + cosmic-text)
        ├── palettes.rs   # dark, light, vibrant (10 ta palitra)
        └── layout.rs     # Matn o'rash (wrap), badge va xona banneri geometriyasi
```

### 2.3. `rust-core/Cargo.toml` (Minimal va tez yig‘iladigan bog‘liqliklar)
```toml
[package]
name = "quiz-rust-core"
version = "0.1.0"
edition = "2021"

[lib]
crate-type = ["cdylib"]

[dependencies]
napi = { version = "2", default-features = false, features = ["napi8", "async", "tokio_rt"] }
napi-derive = "2"
serde = { version = "1", features = ["derive"] }
serde_json = "1"
rayon = "1.10"
flate2 = "1.0"
sha2 = "0.10"
hex = "0.4"
tiny-skia = "0.11"
cosmic-text = "0.12"
png = "0.17"

[build-dependencies]
napi-build = "2"

[profile.release]
lto = true
codegen-units = 1
opt-level = 3
strip = true
```

### 2.4. Xavfsiz JS Bridge (`src/services/rustBridge.js`)
`src/services/rustBridge.js` yarating:
- `.node` faylni xavfsiz `try { require(...) } catch` bilan yuklaydi (Linux `quiz_rust_core.linux-x64-gnu.node`, macOS/Windows dev binary’larni avtomatik aniqlaydi).
- Agar `.node` mavjud bo‘lmasa, `isAvailable() === false` qaytaradi va **hech qachon** ilovani qulatmaydi.
- Har bir metod (`indexTimetableFromFile`, `indexTimetableFromBuffer`, `diffSchedules`, `renderSchedulePng`) ichida `featureFlagService.isFeatureEnabledSync(...)` tekshiruvi va xato chiqsa `featureFlagService.recordFeatureError(flagKey, err)` + fallback chaqiruvi bo‘ladi.

### ✅ DoD (Bosqich 2):
- [ ] `rust-core` ichida `health_check() -> String` (`"ok"`) funksiyasi yozilgan.
- [ ] Lokal muhitda `cargo check` xatosiz o‘tadi.
- [ ] `src/services/rustBridge.js` native modul yo‘q bo‘lganda ham `npm test` ni buzmaydi.

---

## 📋 BOSQICH 3: Rust EduPage Indexer, SHA-256 Hasher va Semantic Diff Engine

**Maqsad:** `timetableIndexer.js` va `scheduleWatcherService.js` dagi og‘ir CPU/RAM operatsiyalarini Rust `AsyncTask` ga ko‘chirish.

### 3.1. Qat’iy Parity Talablari (Xatoliklarning oldini olish)
AI agent quyidagi mantiqlarni JS koddan (`groupNormalizer.js`, `timetableIndexer.js`, `scheduleWatcherService.js`) **aynan** ko‘chirishi shart:
1. **`normalizer.rs`:**
   - `CYRILLIC_LOOKALIKES` xaritasi (А->A, В->B, С->C, Е->E, Н->H, К->K, М->M, О->O, Р->P, Т->T, Х->X, У->U, І->I).
   - `normalize_group_name`: transliterate -> uppercase -> strip `[^A-Z0-9]` -> regex `^([A-Z]+\d+)([IRK])(\d{2})$` -> `$1$3$2`.
   - `parse_room_location`: `bochka`, `bino`, `slash` (`1/...` -> `4-bino`), `roomLetter`, `dash`, `korpus`, `litsey`, `rektorat`, `sport zal`, `asosiy` qoidalari.
2. **`indexer.rs`:**
   - Input: `file_path: String` (to‘g‘ridan-to‘g‘ri SSD dan `fs::read` qiladi) **yoki** `buffer: Buffer` (agar `0x1f 0x8b` magic bytes bo‘lsa `flate2::read::GzDecoder` bilan ochadi).
   - Sanity Validation: `classes.len() >= 50 && cards.len() >= 100 && lessons.len() >= 50`.
   - `compute_schedule_hash`: har bir guruh uchun `getSimplifiedSchedule` formatida (`subject`, `teacher`, `room`, `subgroup`, `weekParity` trim qilingan va deterministik tartiblangan) JSON string yasab `SHA-256` hex qaytarish. **DIQQAT:** JSON key tartibi JS `JSON.stringify` bilan 100% bir xil bo‘lishi shart!
   - `rayon` yordamida 1 300+ guruhning hash’larini parallel hisoblash.
3. **`differ.rs`:**
   - `scheduleWatcherService.js` dagi `diffGroupSchedules(oldSched, newSched)` ning barcha 6 bosqichi:
     1. Identical match
     2. Same subject in same period (`ROOM_AND_TEACHER`, `ROOM`, `TEACHER`)
     3. Same teacher in same period (`SUBJECT`)
     4. Cross-period / cross-day move (`LESSON_MOVED`)
     5. Pure cancelled (`LESSON_CANCELLED`)
     6. Pure added (`LESSON_ADDED`)
     7. Empty old -> `SCHEDULE_FULL_OVERVIEW`.

### 3.2. Integratsiya Nuqtalari
- `src/services/edupage/timetableIndexer.js`:
  - `FEATURE_RUST_INDEXER` yoqilgan va `rustBridge.isAvailable()` bo‘lsa, disk/gzip dan o‘qishda Rust’ni chaqirish.
- `src/services/scheduleWatcherService.js`:
  - `checkScheduleChanges` da barcha guruhlarni solishtirishda Rust diff engine’dan foydalanish (fallback: mavjud JS loop).

### ✅ DoD (Bosqich 3):
- [ ] `scripts/test_rust_indexer_parity.js` yaratilgan:
  - `tests/fixtures/rust_parity_fixture.json` dagi barcha guruhlar uchun Rust `compute_schedule_hash` === JS `computeScheduleHash` (100% moslik).
  - Rust `diffGroupSchedules` === JS `diffGroupSchedules` (barcha 7 ta diff turi bo‘yicha).
  - Rust `emptyRoomsMatrix` === JS `emptyRoomsMatrix`.
- [ ] `npm test` 100% yashil.

---

## 📋 BOSQICH 4: Rust 2D Timetable Image Renderer (`tiny-skia` + `cosmic-text`)

**Maqsad:** `src/services/imageService.js` dagi `sharp` (SVG -> PNG) o‘rniga SVG XML’siz to‘g‘ridan-to‘g‘ri 2D rasterizatsiya qiluvchi Rust renderer yozish (~15–40 ms, minimal off-heap RAM).

### 4.1. Shriftlarni Binary ichiga joylash
- `assets/fonts/` papkasidagi `Inter` (Regular, Bold, ExtraBold/Black) `.ttf`/`.otf` fayllarini `include_bytes!` orqali `cosmic_text::FontSystem` ga yuklang.
- `FontSystem` ni `std::sync::OnceLock` (yoki thread-local / Mutex pool) orqali bir marta initsializatsiya qiling — har bir rasm uchun shriftni qayta yuklamang!

### 4.2. Vizual va Geometrik Parity (`imageService.js` asosida)
- O‘lchamlar: `DAY_W = 150`, `TITLE_H = 128`, `HDR_H = 124`, `CELL_H = 220`, `MARGIN = 9`, `TARGET_MIN_CELL_W = 350`, `CONTENT_W = max(1770, max_period * 350)`.
- 3 ta mavzu (`dark`, `light`, `vibrant`) va har birida 10 ta fan palitrasi (`lecture`, `seminar`, `lab`, `practice`) ranglari `imageService.js` dagi hex kodlar bilan 100% bir xil bo‘lishi shart.
- Karta tuzilmasi:
  1. Rounded rect (`rx = 14`) + `1.8px` border.
  2. Yuqori chapda Format Badge pill (`MA'RUZA`, `SEMINAR`, `LABORATORIYA`, `AMALIY`, `DARS`).
  3. Yuqori o‘ngda O‘qituvchi ismi (1 qator yoki 2 qator stacked).
  4. Markazda Fan nomi (dinamik font-size va wrap, pastki bannerga tegmasligi uchun height guard).
  5. Pastda to‘liq kenglikdagi Xona banneri (`bannerH = 46`, pastki burchaklari `14px` yumaloq).
- Chiqish: `png` crate orqali `Compression::Fast` bilan `Vec<u8>` -> `napi::bindgen_prelude::Buffer` (zero-copy).
- `AsyncTask` ichida bajariladi — Node.js main thread 0 ms bloklanadi.

### 4.3. `src/services/imageService.js` ga Integratsiya
- `generateScheduleImage(className, schedule, themeName = 'dark', options = {})`:
  - Agar `options?.returnSvg` bo‘lsa, har doim mavjud SVG generatorni ishlating.
  - Aks holda `FEATURE_RUST_IMAGE` yoqilgan va `rustBridge.isAvailable()` bo‘lsa:
    - `rustBridge.renderSchedulePng({ className, schedule, themeName })` ni chaqiring.
    - Xatolik yuz bersa, `featureFlagService.recordFeatureError('FEATURE_RUST_IMAGE', err)` chaqirib, avtomatik `sharp` fallback’ga o‘ting.

### ✅ DoD (Bosqich 4):
- [ ] `scripts/test_rust_image_render.js` yaratilgan:
  - 3 ta mavzu (`dark`, `light`, `vibrant`) uchun valid PNG (`89 50 4E 47` header) generatsiya qiladi.
  - O‘zbekcha maxsus belgilar (`o‘`, `g‘`, `‘`) va kirill/lotin matnlar kvadrat (`□`) bo‘lib qolmaydi.
  - Generatsiya vaqti < 60 ms, RSS o‘sishi < 20 MB (ketma-ket 50 ta render stress-testida xotira sizib chiqmaydi).
- [ ] `npm test` 100% yashil.

---

## 📋 BOSQICH 5: GitHub Actions CI/CD va `Dockerfile` Integratsiyasi

**Maqsad:** Northflank Free Tier’da Rust compile qilmasdan, tayyor `linux-x64-gnu` `.node` binary’ni xavfsiz yetkazib berish.

### 5.1. GitHub Actions Workflow (`.github/workflows/build-rust-core.yml`)
- Trigger: `rust-core/**` o‘zgarganda yoki manual `workflow_dispatch`.
- Runner: `ubuntu-latest` (glibc, x86_64 — Debian Bookworm bilan moslik uchun `debian:bookworm-slim` container ichida yoki `cross` bilan yig‘ish tavsiya etiladi, shunda `GLIBC_2.38+` versiya konflikti chiqmaydi!).
  - **MUHIM SENIOR ESLATMA:** `ubuntu-24.04` da `glibc 2.39`, `node:22-bookworm-slim` (Debian 12) da esa `glibc 2.36` bor! Shu sababli GitHub Actions job’ini **`container: rust:1.83-bookworm`** ichida yurgizing. Bu `GLIBC_2.38 not found` xatosini 100% oldini oladi.
- Artifact: `quiz_rust_core.linux-x64-gnu.node` faylini GitHub Release / prebuilt papkaga joylash.

### 5.2. `Dockerfile` Yangilanishi
- Baza: `FROM node:22-bookworm-slim` (o‘zgarmaydi).
- Tayyor `quiz_rust_core.linux-x64-gnu.node` faylini `rust-core/` papkasiga `COPY` qilish.
- `Dockerfile` ichida `rustup` yoki `cargo` o‘rnatilmaydi (image hajmi va build vaqti minimal qoladi).

### ✅ DoD (Bosqich 5):
- [ ] `docker build` muvaffaqiyatli va < 2 daqiqada tugaydi, RAM < 400 MB.
- [ ] Konteyner ichida `node -e "console.log(require('./src/services/rustBridge').healthCheck())"` `"ok"` qaytaradi (`GLIBC` xatosiz).

---

## 📋 BOSQICH 6: Canary Rollout, Monitoring va `sharp` ni Olib Tashlash

**Maqsad:** Production’da nol downtime bilan Rust’ga o‘tish va RAM iste’molini 75–120 MB gacha tushirish.

### 6.1. Bosqichma-bosqich Yoqish (`/flags` Admin Paneli orqali)
1. `ADMIN_ONLY`: Admin o‘zi `/hafta` va `/check_schedule` ni tekshiradi, rasm sifatini vizual solishtiradi.
2. `BETA_USERS`: 5–10 nafar beta talabada sinov (24 soat).
3. `PERCENT_20` -> `PERCENT_50`: Watchdog loglari (`RSS`, `External`, `Heap`) va Sentry xatolari kuzatiladi.
4. `PUBLIC`: 100% foydalanuvchilar Rust engine’ga o‘tadi.

### 6.2. Yakuniy Tozalash (Faqat 7 kunlik barqaror `PUBLIC` ishlashdan keyin)
1. `package.json` dan `sharp` ni olib tashlash.
2. `index.js` boshidagi `sharp.cache(false); sharp.concurrency(1);` qatorlarini olib tashlash.
3. `src/services/imageService.js` dagi `sharp` fallback’ini olib tashlab, toza Rust wrapper qoldirish.
4. `watchdogService.js` da real RAM iste’moli 75–120 MB atrofida barqarorlashganini tasdiqlash.

---

## 🛡️ AI AGENT ANTI-PATTERNS CHECKLIST (BULARNI QILMANG!)

- ❌ `entrypoint.sh` da `./rust_engine &` fonda ishga tushirmang.
- ❌ `ubuntu-latest` host glibc (2.39) da yig‘ilgan `.node` faylni Debian 12 (`glibc 2.36`) konteyneriga tashlamang — doim `rust:*-bookworm` konteynerida build qiling.
- ❌ `computeScheduleHash` da JSON kalitlari tartibini o‘zgartirmang.
- ❌ `src/handlers/*` fayllariga Rust’ni to‘g‘ridan-to‘g‘ri import qilmang — barcha chaqiruvlar faqat `imageService.js`, `timetableIndexer.js`, `scheduleWatcherService.js` -> `rustBridge.js` orqali o‘tsin.
- ❌ `RenderSemaphore` ni olib tashlamang (Rust ham bir vaqtda 50 ta 1080p pixmap ajratsa RAM oshishi mumkin; `RenderSemaphore(2)` yoki `(3)` xavfsizlik chegarasi sifatida qolsin).