import { describe, expect, it } from "vitest";
import {
  followScrollTop,
  jumpLatestLabel,
  pinFollow,
  reduceFollowArrival,
  reduceFollowScroll,
  transcriptNearBottom,
} from "./transcript.js";

describe("transcript follow", () => {
  it("follows only when the reader is already near the bottom", () => {
    expect(transcriptNearBottom(900, 1000, 100)).toBe(true);
    expect(transcriptNearBottom(852, 1000, 100)).toBe(true);
    expect(transcriptNearBottom(851, 1000, 100)).toBe(false);
    expect(transcriptNearBottom(0, 1000, 100)).toBe(false);
  });

  it("does not move a reader who scrolled up when later rows arrive", () => {
    const away = reduceFollowScroll(pinFollow(), { scrollTop: 0, scrollHeight: 1000, clientHeight: 100 }, false);
    expect(away).toEqual({ following: false, unseen: 0 });
    const withNews = reduceFollowArrival(away, 2);
    expect(withNews).toEqual({ following: false, unseen: 2 });
    expect(followScrollTop(withNews, { scrollHeight: 1400, clientHeight: 100 })).toBeUndefined();
    expect(reduceFollowArrival(withNews, 0)).toEqual(withNews);
    expect(reduceFollowArrival(withNews, -1)).toEqual(withNews);
  });

  it("keeps following through a scroll the transcript itself caused", () => {
    const pinned = { following: true, unseen: 2 };
    const held = reduceFollowScroll(pinned, { scrollTop: 0, scrollHeight: 1000, clientHeight: 100 }, true);
    expect(held).toEqual(pinned);
    expect(followScrollTop(held, { scrollHeight: 1000, clientHeight: 100 })).toBe(900);
    expect(reduceFollowArrival(pinFollow(), 3)).toEqual(pinFollow());
  });

  it("clears unseen once the reader returns to the latest line", () => {
    const away = { following: false, unseen: 4 };
    expect(reduceFollowScroll(away, { scrollTop: 900, scrollHeight: 1000, clientHeight: 100 }, false)).toEqual({
      following: true,
      unseen: 0,
    });
    expect(followScrollTop(pinFollow(), { scrollHeight: 80, clientHeight: 200 })).toBeUndefined();
  });

  it("names the jump control from how many rows are below", () => {
    expect(jumpLatestLabel(0)).toBe("回到最新");
    expect(jumpLatestLabel(1)).toBe("1 条新消息");
    expect(jumpLatestLabel(12)).toBe("12 条新消息");
  });
});
