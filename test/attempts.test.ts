import { afterEach, describe, expect, it, vi } from "vitest";
import { giveBack, take } from "../server/attempts.ts";

describe("counting attempts", () => {
  afterEach(() => vi.useRealTimers());

  it("refuses over the limit until the window ends", () => {
    vi.useFakeTimers();
    expect([1, 2, 3].map(() => take("a", 2))).toEqual([true, true, false]);
    vi.advanceTimersByTime(15 * 60_000 + 1);
    expect(take("a", 2)).toBe(true);
  });

  it("keeps a longer window when given one", () => {
    vi.useFakeTimers();
    const day = 86_400_000;
    expect([1, 2, 3].map(() => take("b", 2, day))).toEqual([true, true, false]);
    vi.advanceTimersByTime(16 * 60_000);
    expect(take("b", 2, day)).toBe(false);
    vi.advanceTimersByTime(day);
    expect(take("b", 2, day)).toBe(true);
  });

  it("gives an attempt back", () => {
    expect(take("c", 1)).toBe(true);
    giveBack("c");
    expect(take("c", 1)).toBe(true);
  });
});
