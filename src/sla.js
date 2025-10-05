const dayjs = require('dayjs');

const PRIORITY_TO_HOURS = {
  low: 72,
  normal: 48,
  high: 24,
  urgent: 8,
};

function computeDueAt(createdAtIso, priority) {
  const hours = PRIORITY_TO_HOURS[priority] || PRIORITY_TO_HOURS.normal;
  return dayjs(createdAtIso).add(hours, 'hour').toISOString();
}

function isBreached(dueAtIso, nowIso = new Date().toISOString()) {
  if (!dueAtIso) return false;
  return dayjs(nowIso).isAfter(dayjs(dueAtIso));
}

module.exports = { computeDueAt, isBreached };
