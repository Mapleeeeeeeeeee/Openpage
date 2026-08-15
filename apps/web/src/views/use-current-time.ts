import { useEffect, useState } from "react";

const CURRENT_TIME_REFRESH_INTERVAL_MS = 60_000;

export function useCurrentTime(fixedTime?: Date): Date {
  const [currentTime, setCurrentTime] = useState(
    () => fixedTime ?? new Date(),
  );

  useEffect(() => {
    if (fixedTime !== undefined) return;

    const timer = window.setInterval(() => {
      setCurrentTime(new Date());
    }, CURRENT_TIME_REFRESH_INTERVAL_MS);

    return () => window.clearInterval(timer);
  }, [fixedTime]);

  return fixedTime ?? currentTime;
}
