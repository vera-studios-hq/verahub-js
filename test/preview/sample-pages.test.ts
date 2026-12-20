import { describe, expect, it } from "vitest";

import { type Query, SamplePages } from "../../src/preview/sample-pages.ts";

/**
 * The preview's paging, on lists longer than the sample's, against the API's rules: up to `limit`
 * items (50 without one), continued after the cursor's last item.
 */
const id = (item: { id: string }): string => item.id;
const ids = (page: { id: string }[]): string[] => page.map(id);
const query = (limit?: number, cursor?: string | null): Query => ({
  ...(limit === undefined ? {} : { limit: [String(limit)] }),
  ...(cursor === undefined || cursor === null ? {} : { cursor: [cursor] }),
});

describe("sample pages", () => {
  const items = Array.from({ length: 51 }, (_, index) => ({ id: `i-${String(index + 1)}` }));

  it("hold 50 items without a limit", () => {
    const first = SamplePages.page(items, "l", id, query());
    expect(first?.items).toHaveLength(50);
    expect(first?.next).toBe("l:i-50");

    const second = SamplePages.page(items, "l", id, query(undefined, first?.next));
    expect(ids(second?.items ?? [])).toEqual(["i-51"]);
    expect(second?.next).toBeNull();
  });

  it("keep a chosen limit, and an item added at the top repeats none", () => {
    const first = SamplePages.page(items, "l", id, query(2));
    expect(ids(first?.items ?? [])).toEqual(["i-1", "i-2"]);

    const grown = [{ id: "new" }, ...items];
    const second = SamplePages.page(grown, "l", id, query(2, first?.next));
    expect(ids(second?.items ?? [])).toEqual(["i-3", "i-4"]);
  });

  it.each([
    [0, 1],
    [-1, 1],
    [101, 100],
    [500, 100],
  ])("keep a limit of %d in the API's range", (limit, count) => {
    const long = Array.from({ length: 150 }, (_, index) => ({ id: `i-${String(index + 1)}` }));
    expect(SamplePages.page(long, "l", id, query(limit))?.items).toHaveLength(count);
  });

  it("tell the list a cursor continues", () => {
    expect(SamplePages.list(query())).toBeNull();
    expect(SamplePages.list(query(undefined, "feed-1:i-3"))).toBe("feed-1");
  });

  it.each(["other:i-3", "l:gone", "garbage"])("refuse the cursor %j of another list or of no item", (cursor) => {
    expect(SamplePages.page(items, "l", id, query(undefined, cursor))).toBeNull();
  });
});
