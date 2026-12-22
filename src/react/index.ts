// React hooks for the VeraHub client, in web apps, Capacitor, and React Native. They hold no state
// of their own beyond React's, and every one works without the others. Client components only:
// frameworks that render on a server (React Server Components) read the directive below.
"use client";

import {
  createContext,
  createElement,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";

import { VeraHubClient, type VeraHubClientOptions } from "../client.ts";
import { withDependenciesOf } from "../internal/dependencies.ts";
import type { Offer } from "../models.ts";
import type { PagedList } from "../paged-list.ts";

/**
 * A client for the signed-in user, or `null` while there is none: pass `null` options while no user
 * is signed in. The hook creates the client after the first render, keeps it while the
 * environment, `userId`, benefit kinds, and log level stay the same, and signs it out when one of
 * them changes or the component unmounts, so one user's client never serves another. A change of
 * `consent` is passed to the client; the newest `token` callback is always the one called.
 */
export function useVeraHubClient(options: VeraHubClientOptions | null): VeraHubClient | null {
  const [client, setClient] = useState<VeraHubClient | null>(null);
  const latest = useRef(options);
  latest.current = options;
  const key =
    options === null
      ? null
      : JSON.stringify([
          options.environment.baseUrl,
          options.userId,
          [...options.benefitKinds].sort(),
          options.logLevel ?? "off",
        ]);

  useEffect(() => {
    const current = latest.current;
    if (key === null || current === null) {
      setClient(null);
      return undefined;
    }
    const created = new VeraHubClient(
      withDependenciesOf(current, {
        ...current,
        token: (userId: string) => (latest.current ?? current).token(userId),
      }),
    );
    setClient(created);
    return () => {
      created.signOut();
    };
  }, [key]);

  const analytics = options?.consent.analytics;
  const personalisation = options?.consent.personalisation;
  useEffect(() => {
    if (client !== null && analytics !== undefined && personalisation !== undefined) {
      client.updateConsent({ analytics, personalisation });
    }
  }, [client, analytics, personalisation]);

  return client;
}

// The page each list is loading, so a second effect run (StrictMode) or a repeated `loadNext()`
// waits for it instead of loading the page after it.
const loading = new WeakMap<object, Promise<unknown>>();

function loadOnce(list: PagedList<unknown>): Promise<unknown> {
  const pending = loading.get(list);
  if (pending !== undefined) {
    return pending;
  }
  const page = list.loadNext().finally(() => loading.delete(list));
  loading.set(list, page);
  return page;
}

const VeraHubContext = createContext<VeraHubClient | null>(null);

/** Makes `client` the one {@link useVeraHub} returns below it. */
export function VeraHubProvider(props: {
  readonly client: VeraHubClient | null;
  readonly children?: ReactNode;
}): ReactNode {
  return createElement(VeraHubContext.Provider, { value: props.client }, props.children);
}

/** The client of the nearest {@link VeraHubProvider}, or `null` while there is none. */
export function useVeraHub(): VeraHubClient | null {
  return useContext(VeraHubContext);
}

/** The state of a list no page of which this component has loaded; no list is one still to come. */
function startOf<Item>(list: PagedList<Item> | null): Omit<PagedListState<Item>, "loadNext"> & {
  readonly list: PagedList<Item> | null;
} {
  return {
    list,
    items: list?.items ?? [],
    isComplete: list?.isComplete ?? false,
    isLoading: list === null || loading.has(list) || (list.items.length === 0 && !list.isComplete),
    error: undefined,
  };
}

/** A {@link PagedList}'s state for rendering, from {@link usePagedList}. */
export interface PagedListState<Item> {
  /** Every item loaded so far, in order. */
  readonly items: readonly Item[];
  /** Whether every page has been loaded. */
  readonly isComplete: boolean;
  /** Whether a page is loading, or, without a list, still to come: there is no client yet. */
  readonly isLoading: boolean;
  /** Why the last page failed to load, if it did; the next `loadNext()` tries it again. */
  readonly error: unknown;
  /** Loads the next page, such as when the user scrolls to the end; does nothing once complete. */
  readonly loadNext: () => void;
}

/**
 * Renders a list the client loads page by page: it loads the first page of `list`, and the next
 * one on `loadNext()`. Pass a new list to start a new feed load, such as on a pull to refresh or
 * another category; keep the same one across renders, with `useMemo`:
 *
 * ```tsx
 * const client = useVeraHub();
 * const list = useMemo(() => client?.offers({ category }) ?? null, [client, category]);
 * const { items, isLoading, isComplete, loadNext } = usePagedList(list);
 * const isEmpty = isComplete && items.length === 0;
 * ```
 *
 * `null` stands for a list still to come, as while {@link useVeraHubClient} creates the client: it
 * is loading. While no user is signed in, or when your own query for the list failed, show something
 * else instead.
 */
export function usePagedList<Item>(list: PagedList<Item> | null): PagedListState<Item> {
  const [state, setState] = useState(() => startOf(list));
  const current = useRef(list);
  current.current = list;

  const load = useCallback((target: PagedList<Item>) => {
    setState((before) => ({ ...(before.list === target ? before : startOf(target)), isLoading: true }));
    loadOnce(target).then(
      () => {
        // An answer for a list the component no longer shows is dropped.
        if (current.current === target) {
          setState({
            list: target,
            items: target.items,
            isComplete: target.isComplete,
            isLoading: false,
            error: undefined,
          });
        }
        return undefined;
      },
      (error: unknown) => {
        if (current.current === target) {
          setState({ list: target, items: target.items, isComplete: target.isComplete, isLoading: false, error });
        }
        return undefined;
      },
    );
  }, []);

  useEffect(() => {
    const start = startOf(list);
    if (list !== null && start.isLoading) {
      // A page under way, such as one another component or an earlier mount started, is waited for.
      load(list);
    } else {
      setState(start);
    }
  }, [list, load]);

  const loadNext = useCallback(() => {
    const target = current.current;
    if (target !== null && !target.isComplete) {
      load(target);
    }
  }, [load]);

  // Before the effect for a new list has run, the state still holds the old one's items.
  const shown = state.list === list ? state : startOf(list);
  return { items: shown.items, isComplete: shown.isComplete, isLoading: shown.isLoading, error: shown.error, loadNext };
}

/**
 * Reports an offer's views for an element on the web: returns a ref callback that reports the
 * offer visible while at least half of the element is in the viewport, and hidden when less is or
 * the element goes away. Without `IntersectionObserver`, as in React Native, it reports nothing:
 * call `client.offerBecameVisible` and `client.offerBecameHidden` from your list's viewability
 * callbacks instead. An element taller than twice the viewport is never half visible; observe a
 * smaller part of it, such as its header.
 *
 * ```tsx
 * const ref = useOfferVisibility(client, offer);
 * return <article ref={ref}>…</article>;
 * ```
 */
export function useOfferVisibility(client: VeraHubClient | null, offer: Offer): (element: Element | null) => void {
  const [element, setElement] = useState<Element | null>(null);

  useEffect(() => {
    if (client === null || element === null || typeof IntersectionObserver !== "function") {
      return undefined;
    }
    let visible = false;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          // The ratio at the crossing can fall a hair below the threshold that reported it.
          const nowVisible = entry.isIntersecting && entry.intersectionRatio >= 0.499;
          if (nowVisible !== visible) {
            visible = nowVisible;
            if (visible) {
              client.offerBecameVisible(offer);
            } else {
              client.offerBecameHidden(offer);
            }
          }
        }
      },
      { threshold: [0.5] },
    );
    observer.observe(element);
    return () => {
      observer.disconnect();
      if (visible) {
        client.offerBecameHidden(offer);
      }
    };
  }, [client, offer, element]);

  return setElement;
}
