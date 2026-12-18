/** A page of a cursor-paged feed; anything else on the first page (such as a notice) is kept as it came. */
export type FeedPage = { events: readonly unknown[]; nextCursor: string | null };

export type PagedFeedState<P extends FeedPage> = {
  /** The current query's pages, or its failure; null until the first answer of any query. */
  result: { ok: true; page: P } | { ok: false } | null;
  /** The first page of the current query has not arrived yet; `result` still shows the previous one. */
  loading: boolean;
  moreBusy: boolean;
  /** The last further page failed; cleared when the next first page arrives. */
  moreFailed: boolean;
};

export type PagedFeed<Q, P extends FeedPage> = {
  getState(): PagedFeedState<P>;
  subscribe(listener: () => void): () => void;
  /** Loads the first page of a new query; answers to any earlier query are dropped. */
  setQuery(query: Q): void;
  /** Loads the first page of the current query again. */
  retry(): void;
  /** Appends the next page of the current query, if there is one. */
  loadMore(): Promise<void>;
};

/** Pages through a feed with `fetchPage(query, cursor)`, where a null cursor asks for the first page. */
export function createPagedFeed<Q, P extends FeedPage>(
  fetchPage: (query: Q, cursor: string | null) => Promise<P>,
): PagedFeed<Q, P> {
  const listeners = new Set<() => void>();
  let state: PagedFeedState<P> = { result: null, loading: false, moreBusy: false, moreFailed: false };
  let current: { query: Q } | null = null;
  let generation = 0;

  const set = (patch: Partial<PagedFeedState<P>>) => {
    state = { ...state, ...patch };
    listeners.forEach((listener) => listener());
  };

  const load = (query: Q) => {
    const loading = ++generation;
    set({ loading: true });
    void fetchPage(query, null).then(
      (page) => {
        if (loading === generation) set({ result: { ok: true, page }, loading: false, moreFailed: false });
      },
      () => {
        if (loading === generation) set({ result: { ok: false }, loading: false, moreFailed: false });
      },
    );
  };

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setQuery(query) {
      current = { query };
      load(query);
    },
    retry() {
      if (current) load(current.query);
    },
    async loadMore() {
      const shown = state.result;
      if (!current || !shown?.ok || !shown.page.nextCursor || state.moreBusy) return;
      const asked = generation;
      set({ moreBusy: true, moreFailed: false });
      try {
        const next = await fetchPage(current.query, shown.page.nextCursor);
        const latest = state.result;
        if (asked === generation && latest?.ok) {
          set({ result: { ok: true, page: { ...latest.page, events: [...latest.page.events, ...next.events], nextCursor: next.nextCursor } as P } });
        }
      } catch {
        if (asked === generation) set({ moreFailed: true });
      } finally {
        set({ moreBusy: false });
      }
    },
  };
}
