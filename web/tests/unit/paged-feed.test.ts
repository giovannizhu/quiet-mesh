import { createPagedFeed } from "@/controller";

type Page = { events: string[]; nextCursor: string | null; note?: string };
type Call = { query: string; cursor: string | null; resolve: (page: Page) => void; reject: (error: unknown) => void };

function fakeSource() {
  const calls: Call[] = [];
  const fetchPage = (query: string, cursor: string | null) => new Promise<Page>((resolve, reject) => {
    calls.push({ query, cursor, resolve, reject });
  });
  return { calls, fetchPage, last: () => calls.at(-1)! };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("paged feed", () => {
  it("has nothing to show until the first page of a query arrives", async () => {
    const source = fakeSource();
    const feed = createPagedFeed(source.fetchPage);
    expect(feed.getState()).toEqual({ result: null, loading: false, moreBusy: false, moreFailed: false });

    feed.setQuery("all");
    expect(feed.getState()).toMatchObject({ result: null, loading: true });
    expect(source.last()).toMatchObject({ query: "all", cursor: null });

    source.last().resolve({ events: ["a", "b"], nextCursor: "c1", note: "first" });
    await settle();
    expect(feed.getState()).toEqual({
      result: { ok: true, page: { events: ["a", "b"], nextCursor: "c1", note: "first" } },
      loading: false, moreBusy: false, moreFailed: false,
    });
  });

  it("appends further pages with the cursor, keeping what the first page said", async () => {
    const source = fakeSource();
    const feed = createPagedFeed(source.fetchPage);
    feed.setQuery("all");
    source.last().resolve({ events: ["a"], nextCursor: "c1", note: "first" });
    await settle();

    void feed.loadMore();
    expect(feed.getState().moreBusy).toBe(true);
    expect(source.last()).toMatchObject({ query: "all", cursor: "c1" });
    source.last().resolve({ events: ["b"], nextCursor: null, note: "second" });
    await settle();

    expect(feed.getState()).toMatchObject({
      result: { ok: true, page: { events: ["a", "b"], nextCursor: null, note: "first" } },
      moreBusy: false,
    });
    await feed.loadMore();
    expect(source.calls).toHaveLength(2);
  });

  it("keeps the shown page while a new query loads, and drops answers to an older query", async () => {
    const source = fakeSource();
    const feed = createPagedFeed(source.fetchPage);
    feed.setQuery("all");
    source.last().resolve({ events: ["a"], nextCursor: "c1" });
    await settle();

    feed.setQuery("approved");
    const first = source.last();
    expect(feed.getState()).toMatchObject({ loading: true, result: { ok: true, page: { events: ["a"] } } });
    feed.setQuery("deleted");
    source.last().resolve({ events: ["d"], nextCursor: null });
    first.resolve({ events: ["late"], nextCursor: null });
    await settle();

    expect(feed.getState()).toMatchObject({ loading: false, result: { ok: true, page: { events: ["d"] } } });
  });

  it("drops a further page that arrives after the query changed", async () => {
    const source = fakeSource();
    const feed = createPagedFeed(source.fetchPage);
    feed.setQuery("all");
    source.last().resolve({ events: ["a"], nextCursor: "c1" });
    await settle();
    void feed.loadMore();
    const more = source.last();
    feed.setQuery("approved");
    source.last().resolve({ events: ["x"], nextCursor: null });
    more.resolve({ events: ["b"], nextCursor: null });
    await settle();

    expect(feed.getState()).toMatchObject({ result: { ok: true, page: { events: ["x"] } }, moreBusy: false });
  });

  it("reports a failed first page, and retries the same query", async () => {
    const source = fakeSource();
    const feed = createPagedFeed(source.fetchPage);
    feed.setQuery("all");
    source.last().reject(new Error("offline"));
    await settle();
    expect(feed.getState()).toMatchObject({ result: { ok: false }, loading: false });

    feed.retry();
    expect(feed.getState()).toMatchObject({ result: { ok: false }, loading: true });
    expect(source.last()).toMatchObject({ query: "all", cursor: null });
    source.last().resolve({ events: ["a"], nextCursor: null });
    await settle();
    expect(feed.getState()).toMatchObject({ result: { ok: true, page: { events: ["a"] } }, loading: false });
  });

  it("keeps the loaded events when a further page fails, until the next first page arrives", async () => {
    const source = fakeSource();
    const feed = createPagedFeed(source.fetchPage);
    feed.setQuery("all");
    source.last().resolve({ events: ["a"], nextCursor: "c1" });
    await settle();

    await Promise.all([feed.loadMore(), Promise.resolve().then(() => source.last().reject(new Error("offline")))]);
    expect(feed.getState()).toMatchObject({ result: { ok: true, page: { events: ["a"], nextCursor: "c1" } }, moreFailed: true, moreBusy: false });

    feed.setQuery("approved");
    expect(feed.getState().moreFailed).toBe(true);
    source.last().resolve({ events: ["b"], nextCursor: null });
    await settle();
    expect(feed.getState().moreFailed).toBe(false);
  });

  it("tells subscribers about every change until they unsubscribe", async () => {
    const source = fakeSource();
    const feed = createPagedFeed(source.fetchPage);
    const listener = vi.fn();
    const unsubscribe = feed.subscribe(listener);
    feed.setQuery("all");
    source.last().resolve({ events: [], nextCursor: null });
    await settle();
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    feed.retry();
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
