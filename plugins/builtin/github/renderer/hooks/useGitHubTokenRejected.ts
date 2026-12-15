import { useEffect, useState } from "react";
import { forgeClient } from "@/clients/forgeClient";
import { onHostResync } from "@/store/hostResyncSignal";
import { BUILTIN_GITHUB_PROVIDER_ID } from "@shared/utils/forgeProviderIds";

/**
 * Whether GitHub is rejecting the token saved on the machine this view works
 * on. Read here rather than from `forgeProviderHealthStore`, which replays only
 * the active project's provider: Settings also opens over a project on another
 * forge, or none. Writing this read back there would mark the rejection as
 * already seen and cost the inbox its row.
 *
 * Saving a token doesn't clear it. Main probes the new one straight away, and
 * only that answer says whether GitHub takes it (#12325).
 */
export function useGitHubTokenRejected(): boolean {
  const [rejected, setRejected] = useState(false);

  useEffect(() => {
    // Moves on with anything newer than a read in flight, whose answer is then dropped.
    let generation = 0;
    const read = () => {
      const asked = ++generation;
      forgeClient.getTokenHealth(BUILTIN_GITHUB_PROVIDER_ID).then(
        (state) => {
          if (generation === asked) setRejected(state?.status === "unhealthy");
        },
        () => {}
      );
    };
    const offPush = forgeClient.onTokenHealthChanged((payload) => {
      if (payload.providerId !== BUILTIN_GITHUB_PROVIDER_ID) return;
      generation += 1;
      setRejected(payload.isUnhealthy);
    });
    const offResync = onHostResync(read);
    read();
    return () => {
      generation += 1;
      offPush();
      offResync();
    };
  }, []);

  return rejected;
}
