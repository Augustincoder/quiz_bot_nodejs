'use strict';

const fs = require('fs');
const zlib = require('zlib');
const { parentPort, workerData, isMainThread } = require('worker_threads');
const { buildIndexedDatabase, FALLBACK_DEFAULT_NUM } = require('../services/edupage/timetableIndexer');

if (isMainThread || !parentPort) {
  throw new Error('timetableIndexWorker must be executed inside a worker thread');
}

function parseRawPayload(data) {
  const { diskPath, rawBuffer } = data || {};
  let buf;

  if (diskPath) {
    buf = fs.readFileSync(diskPath);
  } else if (rawBuffer !== undefined && rawBuffer !== null) {
    buf = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer);
  } else {
    throw new Error('timetableIndexWorker requires diskPath or rawBuffer');
  }

  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    buf = zlib.gunzipSync(buf);
  }

  const raw = JSON.parse(buf.toString('utf8'));
  return raw;
}

try {
  const raw = parseRawPayload(workerData);
  const resolvedDefaultNum = workerData?.defaultNum || raw?._defaultNum || FALLBACK_DEFAULT_NUM || '94';
  const db = buildIndexedDatabase(raw, resolvedDefaultNum);

  parentPort.postMessage({
    ok: true,
    result: {
      raw: null,
      defaultNum: db.defaultNum,
      fetchedAt: db.fetchedAt,
      classesById: db.classesById,
      classesByName: db.classesByName,
      classNamesList: db.classNamesList,
      schedulesByClassId: db.schedulesByClassId,
      buildingsByClassId: db.buildingsByClassId,
      emptyRoomsMatrix: db.emptyRoomsMatrix,
      _cardCount: db._cardCount,
      _classCount: db._classCount,
      _lessonCount: db._lessonCount,
      isUnchanged: db.isUnchanged,
      isFromCircuitBreakerFallback: db.isFromCircuitBreakerFallback,
    },
  });
  parentPort.close();
} catch (err) {
  parentPort.postMessage({
    ok: false,
    error: err && err.message ? err.message : String(err),
  });
  parentPort.close();
}
