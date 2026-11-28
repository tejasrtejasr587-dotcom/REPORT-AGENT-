'use strict';

function pad2(n) {
  return String(Math.trunc(n)).padStart(2, '0');
}

/**
 * Formats an instant into ISO 8601 with an explicit local timezone offset
 * (e.g., 2026-11-28T22:15:00+05:30).
 *
 * @param {Date|number} [input]
 * @param {number|null} [offsetEastMinutes] Optional signed minutes east of UTC (e.g. +330 for +05:30).
 * @returns {string}
 */
function formatIsoLocal(input = new Date(), offsetEastMinutes = null) {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) {
    throw new RangeError('Invalid date passed to formatIsoLocal');
  }

  const eastMin =
    offsetEastMinutes === null || offsetEastMinutes === undefined
      ? -date.getTimezoneOffset()
      : Math.trunc(offsetEastMinutes);

  if (!Number.isFinite(eastMin) || eastMin < -14 * 60 || eastMin > 14 * 60) {
    throw new RangeError(`Invalid timezone offset minutes: ${offsetEastMinutes}`);
  }

  const shifted = new Date(date.getTime() + eastMin * 60_000);
  const year = shifted.getUTCFullYear();
  const month = pad2(shifted.getUTCMonth() + 1);
  const day = pad2(shifted.getUTCDate());
  const hour = pad2(shifted.getUTCHours());
  const minute = pad2(shifted.getUTCMinutes());
  const second = pad2(shifted.getUTCSeconds());

  const sign = eastMin >= 0 ? '+' : '-';
  const absMin = Math.abs(eastMin);
  const offH = pad2(Math.floor(absMin / 60));
  const offM = pad2(absMin % 60);

  return `${year}-${month}-${day}T${hour}:${minute}:${second}${sign}${offH}:${offM}`;
}

/**
 * Formats an ISO timestamp for safe Windows filenames (no colons).
 *
 * @param {Date|number} [input]
 * @param {number|null} [offsetEastMinutes]
 * @returns {string}
 */
function formatSafeFileTimestamp(input = new Date(), offsetEastMinutes = null) {
  return formatIsoLocal(input, offsetEastMinutes).replace(/[:+]/g, '-');
}

const ISO_WITH_OFFSET_RE =
  /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Parses an ISO 8601 timestamp preserving its recorded local date and hour
 * without converting into the host's current timezone.
 *
 * @param {string} isoString
 * @returns {{ dateKey: string, hour: number, minute: number, second: number, offset: string, epochMs: number } | null}
 */
function parseIsoWithOffset(isoString) {
  if (typeof isoString !== 'string') {
    return null;
  }
  const match = ISO_WITH_OFFSET_RE.exec(isoString.trim());
  if (!match) {
    return null;
  }
  const epochMs = Date.parse(isoString);
  if (Number.isNaN(epochMs)) {
    return null;
  }
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  const second = Number(match[4]);
  if (hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  return {
    dateKey: match[1],
    hour,
    minute,
    second,
    offset: match[5],
    epochMs,
  };
}

/**
 * Creates a wall-clock helper supporting injected fixed timestamps in tests.
 *
 * @param {{ nowMs?: () => number, offsetEastMinutes?: number | null }} [options]
 */
function createClock(options = {}) {
  const nowMs = typeof options.nowMs === 'function' ? options.nowMs : () => Date.now();
  const offsetEastMinutes =
    options.offsetEastMinutes === undefined ? null : options.offsetEastMinutes;

  return {
    nowMs,
    nowIso: () => formatIsoLocal(nowMs(), offsetEastMinutes),
    nowSafeStamp: () => formatSafeFileTimestamp(nowMs(), offsetEastMinutes),
  };
}

module.exports = {
  createClock,
  formatIsoLocal,
  formatSafeFileTimestamp,
  parseIsoWithOffset,
};
