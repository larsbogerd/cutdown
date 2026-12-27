import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStripLoader, stripRequestUrl } from "./zoomStrip";

const base = "http://127.0.0.1:1/session/a/filmstrip?token=t";
const first = { start: 1, end: 2 };
const second = { start: 3, end: 4 };

describe("zoomed strip loader", () => {
  const onLoading = vi.fn();
  const onLoaded = vi.fn();
  const revoke = vi.fn();
  const warn = vi.fn();
  let requests: Array<{ signal: AbortSignal; respond: (response: Response) => void }>;

  beforeEach(() => {
    requests = [];
    let urls = 0;
    vi.stubGlobal("fetch", (_: string, { signal }: { signal: AbortSignal }) =>
      new Promise<Response>((resolve, reject) => {
        requests.push({ signal, respond: resolve });
        signal.addEventListener("abort", () => reject(signal.reason));
      })
    );
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:${++urls}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(revoke);
    vi.spyOn(console, "warn").mockImplementation(warn);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const mock of [onLoading, onLoaded, revoke, warn]) mock.mockReset();
  });

  it("builds the request URL", () => {
    expect(stripRequestUrl(base, { start: 1.23456, end: 2 })).toBe(
      `${base}&start=1.235&end=2.000&tiles=16`
    );
  });

  it("hands over the strip and stops loading", async () => {
    const loader = createStripLoader({ onLoading, onLoaded }, async () => {});
    const done = loader.load(base, first);
    expect(onLoading.mock.calls).toEqual([[first]]);
    requests[0].respond(new Response("jpeg"));
    await done;
    expect(onLoaded.mock.calls).toEqual([[{ ...first, url: "blob:1" }]]);
    expect(onLoading).toHaveBeenLastCalledWith(null);
    expect(revoke).not.toHaveBeenCalled();
  });

  it("aborts the previous request silently and only delivers the newest", async () => {
    const loader = createStripLoader({ onLoading, onLoaded }, async () => {});
    const stale = loader.load(base, first);
    const fresh = loader.load(base, second);
    expect(requests[0].signal.aborted).toBe(true);
    await stale;
    // The stale request must not end the loading state of the new one.
    expect(onLoading).toHaveBeenLastCalledWith(second);
    requests[1].respond(new Response("jpeg"));
    await fresh;
    expect(onLoaded.mock.calls).toEqual([[{ ...second, url: "blob:1" }]]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("revokes a strip that is cancelled while decoding", async () => {
    let decoded = () => {};
    const decode = vi.fn(() => new Promise<void>((resolve) => (decoded = resolve)));
    const loader = createStripLoader({ onLoading, onLoaded }, decode);
    const done = loader.load(base, first);
    requests[0].respond(new Response("jpeg"));
    await vi.waitFor(() => expect(decode).toHaveBeenCalled());
    loader.cancel();
    decoded();
    await done;
    expect(revoke.mock.calls).toEqual([["blob:1"]]);
    expect(onLoaded).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("stops loading when the server fails", async () => {
    const loader = createStripLoader({ onLoading, onLoaded }, async () => {});
    const done = loader.load(base, first);
    requests[0].respond(new Response("", { status: 500 }));
    await done;
    expect(onLoading).toHaveBeenLastCalledWith(null);
    expect(onLoaded).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
  });
});
