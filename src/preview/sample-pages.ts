/** A query as the preview reads it: each name with its values. */
export type Query = Readonly<Record<string, readonly string[]>>;

/** One page of a sample list, and the next page's cursor if there is one. */
export interface SamplePage<Item> {
  readonly items: Item[];
  readonly next: string | null;
}

/**
 * The API's paging on a sample list: up to `limit` items (1 to 100, 50 without one) after the
 * cursor's last item. The cursor is `<list>:<id of the page's last item>`, so an item added at the
 * top between two pages repeats none, as with the API's keyset cursors.
 */
export const SamplePages = {
  /** The list a cursor continues; `null` for a first page. */
  list(query: Query): string | null {
    return cursorOf(query)?.list ?? null;
  },

  /**
   * The page of `items` the query asks for in `list`; `null` when the cursor is not one of `list`
   * or names no item of it.
   */
  page<Item>(items: readonly Item[], list: string, id: (item: Item) => string, query: Query): SamplePage<Item> | null {
    let start = 0;
    if (query["cursor"] !== undefined) {
      const cursor = cursorOf(query);
      const index = cursor === null || cursor.list !== list ? -1 : items.findIndex((item) => id(item) === cursor.after);
      if (index < 0) {
        return null;
      }
      start = index + 1;
    }
    const limit = query["limit"]?.[0];
    const asked = limit !== undefined && /^-?\d+$/.test(limit) ? Number(limit) : 50;
    const end = start + Math.min(Math.max(asked, 1), 100, items.length - start);
    const page = items.slice(start, end);
    const last = page[page.length - 1];
    return { items: page, next: end < items.length && last !== undefined ? `${list}:${id(last)}` : null };
  },
};

function cursorOf(query: Query): { list: string; after: string } | null {
  const cursor = query["cursor"]?.[0];
  const colon = cursor?.lastIndexOf(":") ?? -1;
  if (cursor === undefined || colon < 0) {
    return null;
  }
  return { list: cursor.slice(0, colon), after: cursor.slice(colon + 1) };
}
