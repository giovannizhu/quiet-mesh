import { act, renderHook, waitFor } from "@testing-library/react";
import { useResource } from "@/components/use-resource";

function deferredLoads<T>() {
  const pending: { resolve: (value: T) => void; reject: (error: unknown) => void }[] = [];
  const load = vi.fn(() => new Promise<T>((resolve, reject) => pending.push({ resolve, reject })));
  return { load, pending, last: () => pending.at(-1)! };
}

describe("useResource", () => {
  it("is loading with nothing to show until the first answer", async () => {
    const loads = deferredLoads<string>();
    const { result } = renderHook(() => useResource(loads.load, ["a"]));
    expect(result.current).toMatchObject({ settled: false, loading: true, data: null, failed: false });

    await act(async () => loads.last().resolve("first"));
    expect(result.current).toMatchObject({ settled: true, loading: false, data: "first", failed: false });
  });

  it("reports a failure, and retries on request", async () => {
    const loads = deferredLoads<string>();
    const { result } = renderHook(() => useResource(loads.load, ["a"]));
    await act(async () => loads.last().reject(new Error("offline")));
    expect(result.current).toMatchObject({ settled: true, loading: false, data: null, failed: true });

    act(() => result.current.retry());
    expect(result.current).toMatchObject({ loading: true, failed: true });
    await act(async () => loads.last().resolve("second"));
    expect(result.current).toMatchObject({ loading: false, data: "second", failed: false });
    expect(loads.load).toHaveBeenCalledTimes(2);
  });

  it("loads again when the key changes, and drops the answer for the old key", async () => {
    const loads = deferredLoads<string>();
    const { result, rerender } = renderHook(({ key }) => useResource(loads.load, [key]), { initialProps: { key: "a" } });
    const stale = loads.last();
    rerender({ key: "b" });
    await act(async () => stale.resolve("for a"));
    expect(result.current).toMatchObject({ loading: true, settled: false });
    await act(async () => loads.last().resolve("for b"));
    expect(result.current).toMatchObject({ loading: false, data: "for b" });
  });

  it("compares keys item by item, so a fresh array with the same items does not reload", async () => {
    const loads = deferredLoads<string>();
    const api = {};
    const { result, rerender } = renderHook(({ key }) => useResource(loads.load, [api, key]), { initialProps: { key: 1 } });
    await act(async () => loads.last().resolve("one"));
    rerender({ key: 1 });
    expect(result.current).toMatchObject({ loading: false, data: "one" });
    expect(loads.load).toHaveBeenCalledTimes(1);
  });

  it("keeps showing the previous value while reloading", async () => {
    const loads = deferredLoads<string>();
    const { result, rerender } = renderHook(({ key }) => useResource(loads.load, [key]), { initialProps: { key: 1 } });
    await act(async () => loads.last().resolve("one"));
    rerender({ key: 2 });
    expect(result.current).toMatchObject({ loading: true, data: "one" });
  });

  it("drops a value it had when a reload fails, unless asked to keep it", async () => {
    const plain = deferredLoads<string>();
    const dropping = renderHook(({ key }) => useResource(plain.load, [key]), { initialProps: { key: 1 } });
    await act(async () => plain.last().resolve("one"));
    dropping.rerender({ key: 2 });
    await act(async () => plain.last().reject(new Error("offline")));
    expect(dropping.result.current).toMatchObject({ data: null, failed: true });

    const keeping = deferredLoads<string>();
    const kept = renderHook(({ key }) => useResource(keeping.load, [key], { keepStaleOnError: true }), { initialProps: { key: 1 } });
    await act(async () => keeping.last().reject(new Error("offline")));
    expect(kept.result.current).toMatchObject({ data: null, failed: true });
    kept.rerender({ key: 2 });
    await act(async () => keeping.last().resolve("two"));
    kept.rerender({ key: 3 });
    await act(async () => keeping.last().reject(new Error("offline")));
    expect(kept.result.current).toMatchObject({ data: "two", failed: false, loading: false });
  });

  it("lets the caller replace the loaded value", async () => {
    const loads = deferredLoads<string[]>();
    const { result } = renderHook(() => useResource(loads.load, ["a"]));
    act(() => result.current.update((items) => [...items, "never"]));
    expect(result.current.data).toBeNull();
    await act(async () => loads.last().resolve(["a"]));
    act(() => result.current.update((items) => [...items, "b"]));
    expect(result.current).toMatchObject({ data: ["a", "b"], loading: false });
  });

  it("turns a load that throws at once into a failure", async () => {
    const { result } = renderHook(() => useResource((): Promise<string> => {
      throw new Error("no");
    }, ["a"]));
    await waitFor(() => expect(result.current.failed).toBe(true));
  });
});
