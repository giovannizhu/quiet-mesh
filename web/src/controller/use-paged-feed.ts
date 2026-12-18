"use client";

import { useSyncExternalStore } from "react";
import type { FeedPage, PagedFeed, PagedFeedState } from "./paged-feed";

export function usePagedFeed<Q, P extends FeedPage>(feed: PagedFeed<Q, P>): PagedFeedState<P> {
  return useSyncExternalStore(feed.subscribe, feed.getState, feed.getState);
}
