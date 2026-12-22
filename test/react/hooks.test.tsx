// @vitest-environment happy-dom
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { createElement, StrictMode, useMemo, type ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";

import type { VeraHubClient, VeraHubClientOptions } from "../../src/client.ts";
import { withDependencies } from "../../src/internal/dependencies.ts";
import type { Offer } from "../../src/models.ts";
import { VeraHubPreviewServer } from "../../src/preview/index.ts";
import {
  usePagedList,
  useOfferVisibility,
  useVeraHub,
  useVeraHubClient,
  VeraHubProvider,
} from "../../src/react/index.ts";
import { answers, FakeAPI, Gate, lastPage, makeClient, ManualClock, offerPage } from "../support/support.ts";

afterEach(cleanup);

const options = (userId: string, analytics = true): VeraHubClientOptions =>
  withDependencies(
    {
      environment: { baseUrl: "https://publisher-api.invalid" },
      userId,
      benefitKinds: ["coupon"],
      consent: { analytics, personalisation: false },
      token: () => Promise.resolve("t-1"),
    },
    { transport: new FakeAPI().transport, clock: new ManualClock() },
  );

describe("useVeraHubClient", () => {
  it("creates one client per user and signs the last one out when the user changes or the component goes", async () => {
    const { result, rerender, unmount } = renderHook<VeraHubClient | null, { options: VeraHubClientOptions | null }>(
      (props) => useVeraHubClient(props.options),
      {
        initialProps: { options: options("user-a") },
      },
    );
    await waitFor(() => expect(result.current?.userId).toBe("user-a"));
    const first = result.current;

    // Equal options in a new object keep the client.
    rerender({ options: options("user-a") });
    expect(result.current).toBe(first);

    rerender({ options: options("user-b") });
    await waitFor(() => expect(result.current?.userId).toBe("user-b"));
    await expect(first?.categories()).rejects.toMatchObject({ kind: "signedOut" });

    const second = result.current;
    rerender({ options: null });
    await waitFor(() => expect(result.current).toBeNull());
    await expect(second?.categories()).rejects.toMatchObject({ kind: "signedOut" });
    unmount();
  });

  it("passes a change of consent to the client", async () => {
    const { result, rerender } = renderHook(
      (props: { analytics: boolean }) => useVeraHubClient(options("user-a", props.analytics)),
      {
        initialProps: { analytics: true },
      },
    );
    await waitFor(() => expect(result.current).not.toBeNull());
    const client = result.current;
    let passed: unknown;
    if (client !== null) {
      client.updateConsent = (consent) => {
        passed = consent;
      };
    }
    rerender({ analytics: false });
    await waitFor(() => expect(passed).toEqual({ analytics: false, personalisation: false }));
    expect(result.current).toBe(client);
  });
});

describe("VeraHubProvider", () => {
  it("gives its client to useVeraHub below it", () => {
    const client = new VeraHubPreviewServer({ benefitKinds: ["coupon"], latency: 0 }).client;
    const wrapper = ({ children }: { children: ReactNode }): ReactNode =>
      createElement(VeraHubProvider, { client }, children);
    expect(renderHook(() => useVeraHub(), { wrapper }).result.current).toBe(client);
    expect(renderHook(() => useVeraHub()).result.current).toBeNull();
    client.signOut();
  });
});

function pagedAPI(): FakeAPI {
  const api = new FakeAPI();
  api.on("GET", "/v1/me/offers", (request) =>
    request.query["cursor"] === undefined
      ? offerPage(["o-1", "o-2"], "feed-a", "c-2")
      : offerPage(["o-3"], "feed-a", null),
  );
  return api;
}

describe("usePagedList", () => {
  it("loads the first page, and the next on loadNext", async () => {
    const client = makeClient(pagedAPI());
    const { result } = renderHook(() => usePagedList(useMemo(() => client.offers(), [])));
    expect(result.current.isLoading).toBe(true);
    await waitFor(() => expect(result.current.items.map((offer) => offer.id)).toEqual(["o-1", "o-2"]));
    expect(result.current.isComplete).toBe(false);
    expect(result.current.isLoading).toBe(false);

    act(() => result.current.loadNext());
    await waitFor(() => expect(result.current.isComplete).toBe(true));
    expect(result.current.items.map((offer) => offer.id)).toEqual(["o-1", "o-2", "o-3"]);
  });

  it("loads one page under StrictMode and for a repeated loadNext", async () => {
    const api = pagedAPI();
    const client = makeClient(api);
    const list = client.offers();
    const { result } = renderHook(() => usePagedList(list), { wrapper: StrictMode });
    act(() => result.current.loadNext());
    await waitFor(() => expect(result.current.items.map((offer) => offer.id)).toEqual(["o-1", "o-2"]));
    expect(api.receivedOf("GET", "/v1/me/offers")).toHaveLength(1);

    act(() => {
      result.current.loadNext();
      result.current.loadNext();
    });
    await waitFor(() => expect(result.current.isComplete).toBe(true));
    expect(api.receivedOf("GET", "/v1/me/offers")).toHaveLength(2);
  });

  it("shows a page a remount waits for", async () => {
    const api = new FakeAPI();
    const gate = new Gate();
    api.on("GET", "/v1/me/offers", async () => {
      await gate.wait();
      return offerPage(["o-1"], "feed-a", null);
    });
    const list = makeClient(api).offers();
    const first = renderHook(() => usePagedList(list));
    first.unmount();
    const second = renderHook(() => usePagedList(list));
    expect(second.result.current.isLoading).toBe(true);
    gate.open();
    await waitFor(() => expect(second.result.current.items.map((offer) => offer.id)).toEqual(["o-1"]));
    expect(second.result.current.isLoading).toBe(false);
    expect(api.receivedOf("GET", "/v1/me/offers")).toHaveLength(1);
  });

  it("starts over with a new list and drops the old one's late answers", async () => {
    const api = new FakeAPI();
    const gate = new Gate();
    api.on("GET", "/v1/me/offers", async (request) => {
      if (request.query["category"]?.[0] === "slow") {
        await gate.wait();
        return offerPage(["slow-1"], "feed-slow", null);
      }
      return offerPage(["fast-1"], "feed-fast", null);
    });
    const client = makeClient(api);
    const { result, rerender } = renderHook(
      (props: { category: string }) =>
        usePagedList(useMemo(() => client.offers({ category: props.category }), [props.category])),
      { initialProps: { category: "slow" } },
    );
    rerender({ category: "fast" });
    await waitFor(() => expect(result.current.items.map((offer) => offer.id)).toEqual(["fast-1"]));
    gate.open();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(result.current.items.map((offer) => offer.id)).toEqual(["fast-1"]);
  });

  it("shows a failed page's error until the next load", async () => {
    const api = new FakeAPI();
    let fail = true;
    api.on("GET", "/v1/me/coupon-codes", () =>
      fail ? answers.problem("request-invalid") : lastPage("responses/listCouponCodes.200"),
    );
    const client = makeClient(api);
    const { result } = renderHook(() => usePagedList(useMemo(() => client.couponCodes(), [])));
    await waitFor(() => expect(result.current.error).toMatchObject({ kind: "unexpected" }));
    fail = false;
    act(() => result.current.loadNext());
    await waitFor(() => expect(result.current.items).toHaveLength(2));
    expect(result.current.error).toBeUndefined();
  });

  it("is loading in every render until the client exists and the first page arrived", async () => {
    const client = makeClient(pagedAPI());
    const renders: { items: number; isLoading: boolean }[] = [];
    const { result, rerender } = renderHook(
      (props: { client: VeraHubClient | null }) => {
        const state = usePagedList(useMemo(() => props.client?.offers() ?? null, [props.client]));
        renders.push({ items: state.items.length, isLoading: state.isLoading });
        return state;
      },
      { initialProps: { client: null as VeraHubClient | null } },
    );
    expect(result.current).toMatchObject({ items: [], isComplete: false, isLoading: true });
    rerender({ client });
    await waitFor(() => expect(result.current.items).toHaveLength(2));
    expect(renders.filter(({ items, isLoading }) => items === 0 && !isLoading)).toEqual([]);

    // Without a client again, such as after a sign-out, the old user's items are gone.
    rerender({ client: null });
    expect(result.current).toMatchObject({ items: [], isComplete: false, isLoading: true });
  });

  it("is loading in the first render of a list whose first page is not loaded", async () => {
    const list = makeClient(pagedAPI()).offers();
    const renders: boolean[] = [];
    const { result } = renderHook(() => {
      const state = usePagedList(list);
      renders.push(state.isLoading);
      return state;
    });
    expect(renders[0]).toBe(true);
    await waitFor(() => expect(result.current.isLoading).toBe(false));
  });

  it("shows a loaded list's items in the first render", async () => {
    const list = makeClient(pagedAPI()).offers();
    await list.loadNext();
    const renders: number[] = [];
    renderHook(() => {
      const state = usePagedList(list);
      renders.push(state.items.length);
      return state;
    });
    expect(renders[0]).toBe(2);
  });
});

describe("useOfferVisibility", () => {
  class FakeObserver {
    static instances: FakeObserver[] = [];
    disconnected = false;
    observed: Element[] = [];

    constructor(readonly callback: (entries: { isIntersecting: boolean; intersectionRatio: number }[]) => void) {
      FakeObserver.instances.push(this);
    }

    observe(element: Element): void {
      this.observed.push(element);
    }

    disconnect(): void {
      this.disconnected = true;
    }

    report(ratio: number): void {
      act(() => this.callback([{ isIntersecting: ratio > 0, intersectionRatio: ratio }]));
    }
  }

  it("reports the offer visible while half of its element is shown, and hidden when it goes", () => {
    const original = globalThis.IntersectionObserver;
    // @ts-expect-error -- the fake has only what the hook uses
    globalThis.IntersectionObserver = FakeObserver;
    try {
      const reports: string[] = [];
      const client = {
        offerBecameVisible: (offer: Offer) => reports.push(`visible ${offer.id}`),
        offerBecameHidden: (offer: Offer) => reports.push(`hidden ${offer.id}`),
      } as unknown as VeraHubClient;
      const offer = { id: "o-1" } as Offer;
      function Card(): ReactNode {
        return createElement("article", { ref: useOfferVisibility(client, offer) });
      }
      const { unmount } = render(createElement(Card));
      const observer = FakeObserver.instances.at(-1);
      expect(observer?.observed).toHaveLength(1);

      observer?.report(0.3);
      observer?.report(0.6);
      observer?.report(1);
      observer?.report(0.2);
      observer?.report(0.5);
      unmount();

      expect(reports).toEqual(["visible o-1", "hidden o-1", "visible o-1", "hidden o-1"]);
      expect(observer?.disconnected).toBe(true);
    } finally {
      globalThis.IntersectionObserver = original;
    }
  });
});
