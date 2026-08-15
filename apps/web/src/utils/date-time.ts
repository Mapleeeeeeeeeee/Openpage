const dateTimeFormatter = new Intl.DateTimeFormat("zh-TW", {
  dateStyle: "medium",
  timeStyle: "short",
});

const MILLISECONDS_PER_HOUR = 60 * 60 * 1000;
const HOURS_PER_DAY = 24;

export function formatDateTime(value: string): string {
  return dateTimeFormatter.format(new Date(value));
}

export function formatRemainingDuration(deadline: string, now: Date): string {
  const remainingMilliseconds = Math.max(0, Date.parse(deadline) - now.getTime());
  const remainingHours = Math.ceil(
    remainingMilliseconds / MILLISECONDS_PER_HOUR,
  );
  const days = Math.floor(remainingHours / HOURS_PER_DAY);
  const hours = remainingHours % HOURS_PER_DAY;
  if (days === 0) return `${hours} 小時`;
  if (hours === 0) return `${days} 天`;
  return `${days} 天 ${hours} 小時`;
}
