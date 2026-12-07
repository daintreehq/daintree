import { useGlobalMinuteClock } from "@/hooks/useGlobalMinuteTicker";
import { formatTimeAgo } from "@/utils/timeAgo";

interface LiveAgeTextProps {
  timestamp: number | string;
}

/**
 * The compact age text ("3m ago") as a leaf that re-renders itself on the
 * shared, observability-gated minute clock, so a list of rows refreshes its
 * labels without the list re-rendering (#6535). Wrap it in the element that
 * carries the tooltip or accessible name.
 */
export function LiveAgeText({ timestamp }: LiveAgeTextProps) {
  const now = useGlobalMinuteClock();
  return <>{formatTimeAgo(timestamp, now)}</>;
}
