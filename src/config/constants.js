'use strict';

/**
 * Centralized University Timetable & Calendar Constants
 * Single source of truth for period timings, day names, and short labels.
 */

const PERIOD_TIMINGS = Object.freeze({
  1: Object.freeze({ num: 1, start: '08:00', end: '09:20', startMins: 480, endMins: 560, bell5MinBeforeEnd: 555 }),
  2: Object.freeze({ num: 2, start: '09:30', end: '10:50', startMins: 570, endMins: 650, bell5MinBeforeEnd: 645 }),
  3: Object.freeze({ num: 3, start: '11:00', end: '12:20', startMins: 660, endMins: 740, bell5MinBeforeEnd: 735 }),
  4: Object.freeze({ num: 4, start: '13:00', end: '14:20', startMins: 780, endMins: 860, bell5MinBeforeEnd: 855 }),
  5: Object.freeze({ num: 5, start: '14:30', end: '15:50', startMins: 870, endMins: 950, bell5MinBeforeEnd: 945 }),
  6: Object.freeze({ num: 6, start: '16:00', end: '17:20', startMins: 960, endMins: 1040, bell5MinBeforeEnd: 1035 }),
  7: Object.freeze({ num: 7, start: '17:30', end: '18:50', startMins: 1050, endMins: 1130, bell5MinBeforeEnd: 1125 }),
  8: Object.freeze({ num: 8, start: '19:00', end: '20:20', startMins: 1140, endMins: 1220, bell5MinBeforeEnd: 1215 }),
});

const PERIOD_TIMES = Object.freeze(
  Object.fromEntries(
    Object.entries(PERIOD_TIMINGS).map(([k, v]) => [k, Object.freeze({ start: v.start, end: v.end })])
  )
);

const PERIOD_INTERVALS = Object.freeze(
  Object.values(PERIOD_TIMINGS).map((v) =>
    Object.freeze({ period: v.num, startMins: v.startMins, endMins: v.endMins })
  )
);

const DAY_NAMES = Object.freeze([
  'Dushanba',
  'Seshanba',
  'Chorshanba',
  'Payshanba',
  'Juma',
  'Shanba',
  'Yakshanba',
]);

const DAY_SHORT_NAMES = Object.freeze(['Dush', 'Sesh', 'Chor', 'Pay', 'Juma', 'Shan']);

module.exports = {
  PERIOD_TIMINGS,
  PERIOD_TIMES,
  PERIOD_INTERVALS,
  DAY_NAMES,
  DAY_SHORT_NAMES,
};
