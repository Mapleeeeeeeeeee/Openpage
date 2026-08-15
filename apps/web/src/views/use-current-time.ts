import { useEffect, useState } from "react";

const CURRENT_TIME_REFRESH_INTERVAL_MS = 60_000;

type CurrentTimeOptions = {
  enabled: boolean;
  fixedTime: Date | undefined;
  nextDeadline: string | undefined;
};

export function useCurrentTime({
  enabled,
  fixedTime,
  nextDeadline,
}: CurrentTimeOptions): Date {
  const [currentTime, setCurrentTime] = useState(
    () => fixedTime ?? new Date(),
  );

  useEffect(() => {
    if (fixedTime !== undefined || !enabled) return;

    const startedAt = new Date();
    setCurrentTime(startedAt);

    const refreshTimer = window.setInterval(() => {
      setCurrentTime(new Date());
    }, CURRENT_TIME_REFRESH_INTERVAL_MS);

    const deadlineTime =
      nextDeadline === undefined ? Number.NaN : Date.parse(nextDeadline);
    const deadlineDelay = deadlineTime - startedAt.getTime();
    const deadlineTimer = deadlineDelay > 0
      ? window.setTimeout(() => setCurrentTime(new Date()), deadlineDelay)
      : undefined;

    return () => {
      window.clearInterval(refreshTimer);
      if (deadlineTimer !== undefined) window.clearTimeout(deadlineTimer);
    };
  }, [enabled, fixedTime, nextDeadline]);

  return fixedTime ?? currentTime;
}
