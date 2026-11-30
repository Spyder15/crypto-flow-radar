export function marketReportSchedule(scheduledTime) {
  const date = new Date(scheduledTime), minute = date.getUTCMinutes();
  if (date.getUTCHours() % 4 !== 0 || minute < 6 || minute > 17) return null;
  return { close: Math.floor(scheduledTime / (4 * 60 * 60e3)) * (4 * 60 * 60e3), batch: (minute - 6) % 6 - 1 };
}
