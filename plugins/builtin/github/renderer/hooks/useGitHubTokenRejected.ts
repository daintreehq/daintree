import { useCallback, useEffect, useRef, useState } from "react";
import { forgeClient } from "@/clients/forgeClient";
import { onHostResync } from "@/store/hostResyncSignal";
import { BUILTIN_GITHUB_PROVIDER_ID } from "@shared/utils/forgeProviderIds";

/**
 * Whether GitHub is rejecting the token saved on the machine this view works
 * on. Read here rather than from `forgeProviderHealthStore`, which replays only
 * the active project's provider: Settings also opens over a project on another
 * forge, or none. Writing this read back there would mark the rejection as
 * already seen and cost the inbox its row.
 */
export function useGitHubTokenRejected(): {
  tokenRejected: boolean;
  /**
   * GitHub just accepted a new token. The verdict on the old one stands in main
   * until its next probe settles, which a rate limit or a network failure can
   * put off, so it is dropped here.
   */
  onTokenAccepted: () => void;
} {
  const [tokenRejected, setTokenRejected] = useState(false);
  // Moves on with anything newer than a read in flight, whose answer is then dropped.
  const generationRef = useRef(0);

  const settle = useCallback((rejected: boolean) => {
    generationRef.current += 1;
    setTokenRejected(rejected);
  }, []);

  useEffect(() => {
    const read = () => {
      const generation = ++generationRef.current;
      forgeClient.getTokenHealth(BUILTIN_GITHUB_PROVIDER_ID).then(
        (state) => {
          if (generationRef.current === generation) {
            setTokenRejected(state?.status === "unhealthy");
          }
        },
        () => {}
      );
    };
    const offPush = forgeClient.onTokenHealthChanged((payload) => {
      if (payload.providerId === BUILTIN_GITHUB_PROVIDER_ID) settle(payload.isUnhealthy);
    });
    const offResync = onHostResync(read);
    read();
    return () => {
      generationRef.current += 1;
      offPush();
      offResync();
    };
  }, [settle]);

  const onTokenAccepted = useCallback(() => settle(false), [settle]);

  return { tokenRejected, onTokenAccepted };
}
