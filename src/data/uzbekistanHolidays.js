'use strict';

/**
 * O'zbekiston Respublikasi rasmiy bayram kunlari va dam olish taqvimi (2026–2027+)
 *
 * Huquqiy asoslar:
 * - O'zbekiston Respublikasi Mehnat kodeksi, 208-modda (Ishlanmaydigan bayram kunlari)
 * - PF-257-son Farmon (2025-yil 24-dekabr): 2026-yilda qo'shimcha dam olish kunlari va ko'chirishlar
 * - PQ-106-son Qaror (2026-yil): Ramazon hayitining birinchi kuni (2026-03-20)
 * - 2027-yil: Mehnat kodeksi 208-modda + yakshanbadan dushanbaga ko'chishlar + oy taqvimi bo'yicha taxminiy Hayit sanalari
 */

const UZ_MONTH_NAMES = Object.freeze([
  'yanvar', 'fevral', 'mart', 'aprel', 'may', 'iyun',
  'iyul', 'avgust', 'sentabr', 'oktabr', 'noyabr', 'dekabr',
]);

// 0=Monday .. 6=Sunday (matches getTashkentDayOfWeek)
const UZ_DAY_NAMES = Object.freeze([
  'Dushanba', 'Seshanba', 'Chorshanba', 'Payshanba', 'Juma', 'Shanba', 'Yakshanba',
]);

const OBSERVANCE_TEMPLATES = Object.freeze([
  {
    mmdd: '01-14',
    title: 'Vatan himoyachilari kuni',
    emoji: '🛡',
    legalBasis: '14-yanvar — Vatan himoyachilari kuni (ish/o‘qish kuni)',
    greetingText: 'Vatan himoyachilari kuni muborak bo‘lsin! Mardlik, jasorat va yurtga sadoqat hamisha hamrohingiz bo‘lsin!',
  },
  {
    mmdd: '06-01',
    title: 'Xalqaro bolalarni himoya qilish kuni',
    emoji: '🎈',
    legalBasis: '1-iyun — Xalqaro bolalarni himoya qilish kuni (ish/o‘qish kuni)',
    greetingText: '1-iyun — Xalqaro bolalarni himoya qilish kuni bilan tabriklaymiz!',
  },
  {
    mmdd: '06-30',
    title: 'Yoshlar kuni',
    emoji: '🚀',
    legalBasis: '30-iyun — O‘zbekiston yoshlari kuni (ish/o‘qish kuni)',
    greetingText: 'Yoshlar kuni muborak bo‘lsin! Bilim, shijoat va yangi marralar sari olg‘a!',
  },
  {
    mmdd: '10-21',
    title: 'O‘zbek tili bayrami kuni',
    emoji: '🇺🇿',
    legalBasis: '21-oktabr — O‘zbek tili bayrami kuni (ish/o‘qish kuni)',
    greetingText: 'O‘zbek tili bayrami muborak bo‘lsin! Ona tilimiz — millatimiz g‘ururi va ma’naviy boyligidir!',
  },
  {
    mmdd: '11-17',
    title: 'Xalqaro talabalar kuni',
    emoji: '🎓',
    legalBasis: '17-noyabr — Xalqaro talabalar kuni (ish/o‘qish kuni)',
    greetingText: 'Xalqaro talabalar kuni muborak! Ilm yo‘lidagi izlanishlaringizda ulkan muvaffaqiyatlar tilaymiz!',
  },
  {
    mmdd: '11-18',
    title: 'Davlat bayrog‘i qabul qilingan kun',
    emoji: '🇺🇿',
    legalBasis: '18-noyabr — O‘zbekiston Respublikasi Davlat bayrog‘i kuni (ish/o‘qish kuni)',
    greetingText: 'Davlat bayrog‘imiz qabul qilingan kun muborak bo‘lsin! Osmonimiz musaffo, bayrog‘imiz baland bo‘lsin!',
  },
]);

function makeObservancesForYear(year) {
  return OBSERVANCE_TEMPLATES.map((tpl) => Object.freeze({
    date: `${year}-${tpl.mmdd}`,
    title: tpl.title,
    emoji: tpl.emoji,
    type: 'observance',
    isDayOff: false,
    sendMorningGreeting: false,
    isTentative: false,
    legalBasis: tpl.legalBasis,
    greetingText: tpl.greetingText,
  }));
}

const UZ_HOLIDAYS_2026 = Object.freeze([
  // ── Dam olish beriladigan bayram va qo'shimcha dam olish kunlari (2026) ──
  Object.freeze({
    date: '2026-01-01',
    title: 'Yangi yil bayrami',
    emoji: '🎆',
    type: 'official_holiday',
    isDayOff: true,
    sendMorningGreeting: true,
    isTentative: false,
    legalBasis: 'O‘zbekiston Respublikasi Mehnat kodeksi, 208-modda',
    greetingText: 'Yangi 2026-yil muborak bo‘lsin! Sizga mustahkam sog‘liq, o‘qishlaringizda ulkan zafarlar va baxt-saodat tilaymiz!',
  }),
  Object.freeze({
    date: '2026-01-02',
    title: 'Qo‘shimcha dam olish kuni — Yangi yil',
    emoji: '🗓',
    type: 'extra_day_off',
    isDayOff: true,
    sendMorningGreeting: false,
    isTentative: false,
    legalBasis: 'Prezidentning 2025-yil 24-dekabrdagi PF-257-son Farmoni',
    greetingText: 'Yangi yil munosabati bilan qo‘shimcha dam olish kuni. Maroqli hordiq chiqaring!',
  }),
  Object.freeze({
    date: '2026-01-03',
    title: 'Qo‘shimcha dam olish kuni — Yangi yil (6 kunliklar uchun ham)',
    emoji: '🗓',
    type: 'extra_day_off',
    isDayOff: true,
    sendMorningGreeting: false,
    isTentative: false,
    legalBasis: 'Prezidentning 2025-yil 24-dekabrdagi PF-257-son Farmoni',
    greetingText: 'Yangi yil ta’tili davom etmoqda. Dam olish kuningiz mazmunli o‘tsin!',
  }),
  Object.freeze({
    date: '2026-03-08',
    title: 'Xalqaro xotin-qizlar kuni',
    emoji: '💐',
    type: 'official_holiday',
    isDayOff: true,
    sendMorningGreeting: true,
    isTentative: false,
    legalBasis: 'O‘zbekiston Respublikasi Mehnat kodeksi, 208-modda',
    greetingText: '8-mart — Xalqaro xotin-qizlar kuni muborak bo‘lsin! Barcha munis onaxonlarimizga va go‘zal talaba qizlarimizga bahoriy kayfiyat va baxt tilaymiz!',
  }),
  Object.freeze({
    date: '2026-03-09',
    title: 'Ko‘chirilgan dam olish kuni — 8-mart',
    emoji: '🗓',
    type: 'transferred_day_off',
    isDayOff: true,
    sendMorningGreeting: false,
    isTentative: false,
    legalBasis: 'Mehnat kodeksi 208-modda / PF-257-son Farmon (yakshanbadan dushanbaga ko‘chirilgan)',
    greetingText: '8-mart bayrami munosabati bilan ko‘chirilgan dam olish kuni!',
  }),
  Object.freeze({
    date: '2026-03-20',
    title: 'Ramazon hayiti (Iyd al-Fitr) 1-kuni',
    emoji: '🌙',
    type: 'official_holiday',
    isDayOff: true,
    sendMorningGreeting: true,
    isTentative: false,
    legalBasis: 'PQ-106-son qaror / Mehnat kodeksi 208-modda',
    greetingText: 'Muborak Ramazon hayiti ayyomingiz qutlug‘ bo‘lsin! Xonadoningizga tinchlik, fayz-baraka va qalbingizga xotirjamlik tilaymiz!',
  }),
  Object.freeze({
    date: '2026-03-21',
    title: 'Navro‘z umumxalq bayrami',
    emoji: '🌸',
    type: 'official_holiday',
    isDayOff: true,
    sendMorningGreeting: true,
    isTentative: false,
    legalBasis: 'O‘zbekiston Respublikasi Mehnat kodeksi, 208-modda',
    greetingText: 'Navro‘zi olam muborak bo‘lsin! Bahoriy yangilanish, mehr-oqibat va yangi ilmiy yutuqlar hamrohingiz bo‘lsin!',
  }),
  Object.freeze({
    date: '2026-03-23',
    title: 'Ko‘chirilgan dam olish kuni — Navro‘z',
    emoji: '🗓',
    type: 'transferred_day_off',
    isDayOff: true,
    sendMorningGreeting: false,
    isTentative: false,
    legalBasis: 'Mehnat kodeksi 208-modda / PF-257-son Farmon (shanbadan dushanbaga ko‘chirilgan)',
    greetingText: 'Navro‘z bayrami munosabati bilan ko‘chirilgan dam olish kuni!',
  }),
  Object.freeze({
    date: '2026-05-09',
    title: 'Xotira va qadrlash kuni',
    emoji: '🎗',
    type: 'official_holiday',
    isDayOff: true,
    sendMorningGreeting: true,
    isTentative: false,
    legalBasis: 'O‘zbekiston Respublikasi Mehnat kodeksi, 208-modda',
    greetingText: '9-may — Xotira va qadrlash kuni! Tinch va osuda kunlarimiz uchun fidoyi ajdodlarimiz xotirasi hamisha qalbimizda!',
  }),
  Object.freeze({
    date: '2026-05-11',
    title: 'Ko‘chirilgan dam olish kuni — 9-may',
    emoji: '🗓',
    type: 'transferred_day_off',
    isDayOff: true,
    sendMorningGreeting: false,
    isTentative: false,
    legalBasis: 'Mehnat kodeksi 208-modda / PF-257-son Farmon (shanbadan dushanbaga ko‘chirilgan)',
    greetingText: 'Xotira va qadrlash kuni munosabati bilan ko‘chirilgan dam olish kuni!',
  }),
  Object.freeze({
    date: '2026-05-27',
    title: 'Qurbon hayiti (Iyd al-Adha) 1-kuni',
    emoji: '🕌',
    type: 'official_holiday',
    isDayOff: true,
    sendMorningGreeting: true,
    isTentative: false,
    legalBasis: 'O‘zbekiston Respublikasi Mehnat kodeksi, 208-modda / Prezident qarori',
    greetingText: 'Qurbon hayiti muborak bo‘lsin! Ushbu ulug‘ ayyomda ezgu niyatlaringiz ijobat, qalbingiz nurafshon bo‘lsin!',
  }),
  Object.freeze({
    date: '2026-05-28',
    title: 'Qo‘shimcha dam olish kuni — Qurbon hayiti',
    emoji: '🗓',
    type: 'extra_day_off',
    isDayOff: true,
    sendMorningGreeting: false,
    isTentative: false,
    legalBasis: 'Prezidentning 2025-yil 24-dekabrdagi PF-257-son Farmoni',
    greetingText: 'Qurbon hayiti munosabati bilan belgilangan qo‘shimcha dam olish kuni!',
  }),
  Object.freeze({
    date: '2026-05-29',
    title: 'Qo‘shimcha dam olish kuni — Qurbon hayiti',
    emoji: '🗓',
    type: 'extra_day_off',
    isDayOff: true,
    sendMorningGreeting: false,
    isTentative: false,
    legalBasis: 'Prezidentning 2025-yil 24-dekabrdagi PF-257-son Farmoni',
    greetingText: 'Qurbon hayiti munosabati bilan belgilangan qo‘shimcha dam olish kuni!',
  }),
  Object.freeze({
    date: '2026-05-30',
    title: 'Qo‘shimcha dam olish kuni — Qurbon hayiti (6 kunliklar uchun ham)',
    emoji: '🗓',
    type: 'extra_day_off',
    isDayOff: true,
    sendMorningGreeting: false,
    isTentative: false,
    legalBasis: 'Prezidentning 2025-yil 24-dekabrdagi PF-257-son Farmoni',
    greetingText: 'Qurbon hayiti munosabati bilan belgilangan qo‘shimcha dam olish kuni!',
  }),
  Object.freeze({
    date: '2026-08-31',
    title: 'Qo‘shimcha dam olish kuni — Mustaqillik bayrami',
    emoji: '🗓',
    type: 'extra_day_off',
    isDayOff: true,
    sendMorningGreeting: false,
    isTentative: false,
    legalBasis: 'Prezidentning 2025-yil 24-dekabrdagi PF-257-son Farmoni',
    greetingText: 'Mustaqillik bayrami arafasidagi qo‘shimcha dam olish kuni!',
  }),
  Object.freeze({
    date: '2026-09-01',
    title: 'O‘zbekiston Respublikasi Mustaqillik kuni',
    emoji: '🇺🇿',
    type: 'official_holiday',
    isDayOff: true,
    sendMorningGreeting: true,
    isTentative: false,
    legalBasis: 'O‘zbekiston Respublikasi Mehnat kodeksi, 208-modda',
    greetingText: 'O‘zbekiston Respublikasi Mustaqilligining 35 yilligi muborak bo‘lsin! Yangi o‘quv yilida ulkan muvaffaqiyatlar tilaymiz!',
  }),
  Object.freeze({
    date: '2026-10-01',
    title: 'O‘qituvchi va murabbiylar kuni',
    emoji: '🎓',
    type: 'official_holiday',
    isDayOff: true,
    sendMorningGreeting: true,
    isTentative: false,
    legalBasis: 'O‘zbekiston Respublikasi Mehnat kodeksi, 208-modda',
    greetingText: '1-oktabr — O‘qituvchi va murabbiylar kuni muborak bo‘lsin! Ustozlarimizga ehtirom va cheksiz minnatdorlik bildiramiz!',
  }),
  Object.freeze({
    date: '2026-12-08',
    title: 'O‘zbekiston Respublikasi Konstitutsiyasi kuni',
    emoji: '📜',
    type: 'official_holiday',
    isDayOff: true,
    sendMorningGreeting: true,
    isTentative: false,
    legalBasis: 'O‘zbekiston Respublikasi Mehnat kodeksi, 208-modda',
    greetingText: '8-dekabr — O‘zbekiston Respublikasi Konstitutsiyasi qabul qilingan kun muborak bo‘lsin! Yurtimizda qonun ustuvorligi, tinchlik va taraqqiyot bardavom bo‘lsin!',
  }),
  Object.freeze({
    date: '2026-12-31',
    title: 'Yangi yil arafasi — Qo‘shimcha dam olish kuni',
    emoji: '🎄',
    type: 'extra_day_off',
    isDayOff: true,
    sendMorningGreeting: true,
    isTentative: false,
    legalBasis: 'Prezidentning 2025-yil 24-dekabrdagi PF-257-son Farmoni',
    greetingText: 'Kirib kelayotgan Yangi 2027-yil muborak bo‘lsin! Bugun dam olish kuni — bayramni yaqinlaringiz davrasida quvonch bilan kutib oling!',
  }),

  // ── Nishonlanadigan, lekin dam olish berilmaydigan kunlar (2026) ──
  ...makeObservancesForYear(2026),
]);

const UZ_HOLIDAYS_2027 = Object.freeze([
  // ── Dam olish beriladigan bayram va ko'chirilgan kunlar (2027) ──
  Object.freeze({
    date: '2027-01-01',
    title: 'Yangi yil bayrami',
    emoji: '🎆',
    type: 'official_holiday',
    isDayOff: true,
    sendMorningGreeting: true,
    isTentative: false,
    legalBasis: 'O‘zbekiston Respublikasi Mehnat kodeksi, 208-modda',
    greetingText: 'Yangi 2027-yil muborak bo‘lsin! Ilm-fan va shaxsiy hayotingizda yuksak cho‘qqilarni zabt etishingizni tilaymiz!',
  }),
  Object.freeze({
    date: '2027-03-08',
    title: 'Xalqaro xotin-qizlar kuni',
    emoji: '💐',
    type: 'official_holiday',
    isDayOff: true,
    sendMorningGreeting: true,
    isTentative: false,
    legalBasis: 'O‘zbekiston Respublikasi Mehnat kodeksi, 208-modda',
    greetingText: '8-mart — Xalqaro xotin-qizlar kuni muborak bo‘lsin! Bahoriy go‘zallik va quvonch hamisha siz bilan bo‘lsin!',
  }),
  Object.freeze({
    date: '2027-03-10',
    title: 'Ramazon hayiti (Iyd al-Fitr) 1-kuni (taxminiy)',
    emoji: '🌙',
    type: 'official_holiday',
    isDayOff: true,
    sendMorningGreeting: true,
    isTentative: true,
    legalBasis: 'Oy taqvimi bo‘yicha taxminiy sana — Prezident qarori bilan tasdiqlanadi',
    greetingText: 'Ramazon hayiti ayyomingiz muborak bo‘lsin! Xonadoningizga tinchlik, baraka va shodlik tilaymiz!',
  }),
  Object.freeze({
    date: '2027-03-21',
    title: 'Navro‘z umumxalq bayrami',
    emoji: '🌸',
    type: 'official_holiday',
    isDayOff: true,
    sendMorningGreeting: true,
    isTentative: false,
    legalBasis: 'O‘zbekiston Respublikasi Mehnat kodeksi, 208-modda',
    greetingText: 'Navro‘zi olam muborak bo‘lsin! Tabiat uyg‘onishi sizga yangi kuch va ilhom olib kelsin!',
  }),
  Object.freeze({
    date: '2027-03-22',
    title: 'Ko‘chirilgan dam olish kuni — Navro‘z',
    emoji: '🗓',
    type: 'transferred_day_off',
    isDayOff: true,
    sendMorningGreeting: false,
    isTentative: false,
    legalBasis: 'Mehnat kodeksi 208-modda (21-mart yakshanbadan dushanbaga ko‘chirilgan)',
    greetingText: 'Navro‘z bayrami yakshanba kuniga to‘g‘ri kelgani sababli ko‘chirilgan dam olish kuni!',
  }),
  Object.freeze({
    date: '2027-05-09',
    title: 'Xotira va qadrlash kuni',
    emoji: '🎗',
    type: 'official_holiday',
    isDayOff: true,
    sendMorningGreeting: true,
    isTentative: false,
    legalBasis: 'O‘zbekiston Respublikasi Mehnat kodeksi, 208-modda',
    greetingText: '9-may — Xotira va qadrlash kuni! Tinchlik va osoyishtalik qadrini asraylik!',
  }),
  Object.freeze({
    date: '2027-05-10',
    title: 'Ko‘chirilgan dam olish kuni — 9-may',
    emoji: '🗓',
    type: 'transferred_day_off',
    isDayOff: true,
    sendMorningGreeting: false,
    isTentative: false,
    legalBasis: 'Mehnat kodeksi 208-modda (9-may yakshanbadan dushanbaga ko‘chirilgan)',
    greetingText: 'Xotira va qadrlash kuni yakshanba kuniga to‘g‘ri kelgani sababli ko‘chirilgan dam olish kuni!',
  }),
  Object.freeze({
    date: '2027-05-17',
    title: 'Qurbon hayiti (Iyd al-Adha) 1-kuni (taxminiy)',
    emoji: '🕌',
    type: 'official_holiday',
    isDayOff: true,
    sendMorningGreeting: true,
    isTentative: true,
    legalBasis: 'Oy taqvimi bo‘yicha taxminiy sana — Prezident qarori bilan tasdiqlanadi',
    greetingText: 'Qurbon hayiti muborak bo‘lsin! Barcha ezgu tilaklaringiz ro‘yobga chiqsin!',
  }),
  Object.freeze({
    date: '2027-09-01',
    title: 'O‘zbekiston Respublikasi Mustaqillik kuni',
    emoji: '🇺🇿',
    type: 'official_holiday',
    isDayOff: true,
    sendMorningGreeting: true,
    isTentative: false,
    legalBasis: 'O‘zbekiston Respublikasi Mehnat kodeksi, 208-modda',
    greetingText: 'O‘zbekiston Respublikasi Mustaqilligi kuni muborak bo‘lsin! Yangi o‘quv yilingiz omadli boshlansin!',
  }),
  Object.freeze({
    date: '2027-10-01',
    title: 'O‘qituvchi va murabbiylar kuni',
    emoji: '🎓',
    type: 'official_holiday',
    isDayOff: true,
    sendMorningGreeting: true,
    isTentative: false,
    legalBasis: 'O‘zbekiston Respublikasi Mehnat kodeksi, 208-modda',
    greetingText: '1-oktabr — O‘qituvchi va murabbiylar kuni muborak bo‘lsin! Ustozlarimizga chuqur ehtirom tilaymiz!',
  }),
  Object.freeze({
    date: '2027-12-08',
    title: 'O‘zbekiston Respublikasi Konstitutsiyasi kuni',
    emoji: '📜',
    type: 'official_holiday',
    isDayOff: true,
    sendMorningGreeting: true,
    isTentative: false,
    legalBasis: 'O‘zbekiston Respublikasi Mehnat kodeksi, 208-modda',
    greetingText: '8-dekabr — Konstitutsiya kuni muborak bo‘lsin! Huquq va erkinliklarimiz kafolati bo‘lgan Bosh qomusimiz barqaror bo‘lsin!',
  }),

  // ── Nishonlanadigan, lekin dam olish berilmaydigan kunlar (2027) ──
  ...makeObservancesForYear(2027),
]);

const FIXED_ART208_HOLIDAYS = Object.freeze([
  { mmdd: '01-01', title: 'Yangi yil bayrami', emoji: '🎆', greetingText: 'Yangi yil muborak bo‘lsin!' },
  { mmdd: '03-08', title: 'Xalqaro xotin-qizlar kuni', emoji: '💐', greetingText: '8-mart — Xalqaro xotin-qizlar kuni muborak bo‘lsin!' },
  { mmdd: '03-21', title: 'Navro‘z umumxalq bayrami', emoji: '🌸', greetingText: 'Navro‘zi olam muborak bo‘lsin!' },
  { mmdd: '05-09', title: 'Xotira va qadrlash kuni', emoji: '🎗', greetingText: '9-may — Xotira va qadrlash kuni muborak bo‘lsin!' },
  { mmdd: '09-01', title: 'O‘zbekiston Respublikasi Mustaqillik kuni', emoji: '🇺🇿', greetingText: 'Mustaqillik kuni muborak bo‘lsin!' },
  { mmdd: '10-01', title: 'O‘qituvchi va murabbiylar kuni', emoji: '🎓', greetingText: '1-oktabr — O‘qituvchi va murabbiylar kuni muborak bo‘lsin!' },
  { mmdd: '12-08', title: 'O‘zbekiston Respublikasi Konstitutsiyasi kuni', emoji: '📜', greetingText: '8-dekabr — Konstitutsiya kuni muborak bo‘lsin!' },
]);

const generatedYearCache = new Map();

function addOneDayIso(isoDate) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + 1, 12, 0, 0));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

/**
 * Generates fixed Labor Code Art. 208 holidays + automatic Sunday->Monday rollovers + observances
 * for future years (2028+).
 */
function generateFixedYearHolidays(year) {
  const numYear = Number(year);
  if (!Number.isInteger(numYear) || numYear < 2000 || numYear > 2100) return [];
  if (generatedYearCache.has(numYear)) return generatedYearCache.get(numYear);

  const list = [];
  const usedDates = new Set();

  for (const tpl of FIXED_ART208_HOLIDAYS) {
    const iso = `${numYear}-${tpl.mmdd}`;
    usedDates.add(iso);
    list.push(Object.freeze({
      date: iso,
      title: tpl.title,
      emoji: tpl.emoji,
      type: 'official_holiday',
      isDayOff: true,
      sendMorningGreeting: true,
      isTentative: false,
      legalBasis: 'O‘zbekiston Respublikasi Mehnat kodeksi, 208-modda',
      greetingText: tpl.greetingText,
    }));

    const [y, m, d] = iso.split('-').map(Number);
    const utcDay = new Date(Date.UTC(y, m - 1, d, 12, 0, 0)).getUTCDay(); // 0 = Sunday
    if (utcDay === 0) {
      const mondayIso = addOneDayIso(iso);
      if (!usedDates.has(mondayIso)) {
        usedDates.add(mondayIso);
        list.push(Object.freeze({
          date: mondayIso,
          title: `Ko‘chirilgan dam olish kuni — ${tpl.title}`,
          emoji: '🗓',
          type: 'transferred_day_off',
          isDayOff: true,
          sendMorningGreeting: false,
          isTentative: false,
          legalBasis: 'Mehnat kodeksi 208-modda (yakshanbadan dushanbaga ko‘chirilgan)',
          greetingText: `${tpl.title} yakshanba kuniga to‘g‘ri kelgani sababli ko‘chirilgan dam olish kuni!`,
        }));
      }
    }
  }

  for (const obs of makeObservancesForYear(numYear)) {
    if (!usedDates.has(obs.date)) {
      list.push(obs);
    }
  }

  list.sort((a, b) => a.date.localeCompare(b.date));
  const frozen = Object.freeze(list);
  generatedYearCache.set(numYear, frozen);
  return frozen;
}

function getBuiltInHolidaysForYear(year) {
  const numYear = Number(year);
  if (numYear === 2026) return UZ_HOLIDAYS_2026;
  if (numYear === 2027) return UZ_HOLIDAYS_2027;
  return generateFixedYearHolidays(numYear);
}

module.exports = {
  UZ_MONTH_NAMES,
  UZ_DAY_NAMES,
  UZ_HOLIDAYS_2026,
  UZ_HOLIDAYS_2027,
  generateFixedYearHolidays,
  getBuiltInHolidaysForYear,
};
