import { afterEach, describe, expect, test } from "bun:test";
import {
  fetchMultiSourceLyrics,
  normalizeTrackForLyrics,
} from "../services/lyrics.service.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("Multi-source lyrics engine", () => {
  test("cleans YouTube - Topic channels, Official MV noise, and Artist - Title headers", () => {
    expect(
      normalizeTrackForLyrics("冥き月のワルツ", "Ariabl'eyeS - Topic", 294.6),
    ).toEqual({
      title: "冥き月のワルツ",
      artist: "Ariabl'eyeS",
      duration: 295,
    });

    expect(
      normalizeTrackForLyrics(
        "Rick Astley - Never Gonna Give You Up (Official Music Video)",
        "Rick Astley",
        213,
      ),
    ).toEqual({
      title: "Never Gonna Give You Up",
      artist: "Rick Astley",
      duration: 213,
    });

    expect(
      normalizeTrackForLyrics(
        "女也 2 : Herstory 2 with Mayday | A-Lin [ 後來的我們 Here, After, Us ] Official Music Video",
        "相信音樂BinMusic",
        300,
      ),
    ).toEqual({
      title: "後來的我們",
      artist: "相信音樂BinMusic",
      duration: 300,
    });
  });

  test("falls back from LRCLIB 404 to NetEase Cloud Music synced LRC", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("lrclib.net/api/get")) {
        return new Response("Not found", { status: 404 });
      }
      if (url.includes("lrclib.net/api/search")) {
        return new Response("[]", { status: 200 });
      }
      if (url.includes("music.163.com/api/search")) {
        return new Response(
          JSON.stringify({
            result: {
              songs: [
                {
                  id: 12345,
                  name: "冥き月のワルツ",
                  duration: 295000,
                  artists: [{ name: "Ariabl'eyeS" }],
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes("music.163.com/api/song/lyric")) {
        return new Response(
          JSON.stringify({
            lrc: {
              lyric: "[00:40.480]Line One\n[00:51.459]Line Two\n",
            },
          }),
          { status: 200 },
        );
      }
      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    const result = await fetchMultiSourceLyrics(
      "冥き月のワルツ",
      "Ariabl'eyeS - Topic",
      295,
    );

    expect(result.provider).toBe("netease");
    expect(result.lines).toEqual([
      { time: 40.48, text: "Line One" },
      { time: 51.459, text: "Line Two" },
    ]);
  });

  test("rejects mismatched artist/title candidates and falls back to plain lyrics", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("lrclib.net/api/get")) {
        return new Response("Not found", { status: 404 });
      }
      if (url.includes("lrclib.net/api/search")) {
        return new Response(
          JSON.stringify([
            {
              trackName: "捂著心跳",
              artistName: "Sabrina 胡恂舞",
              duration: 195,
              syncedLyrics: null,
              plainLyrics: "第一句歌詞\n第二句歌詞\n第三句歌詞",
            },
          ]),
          { status: 200 },
        );
      }
      if (url.includes("music.163.com/api/search")) {
        // 錯誤同名近似曲（應被評分機制剔除！）
        return new Response(
          JSON.stringify({
            result: {
              songs: [
                {
                  id: 99999,
                  name: "心跳",
                  duration: 195000,
                  artists: [{ name: "張葉蕾" }],
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes("krcs.kugou.com/search")) {
        return new Response(JSON.stringify({ candidates: [] }), { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    const result = await fetchMultiSourceLyrics(
      "捂著心跳",
      "Sabrina 胡恂舞",
      195,
    );

    expect(result.provider).toBe("plain");
    expect(result.lines).toEqual([
      { time: -1, text: "第一句歌詞" },
      { time: -1, text: "第二句歌詞" },
      { time: -1, text: "第三句歌詞" },
    ]);
  });
});
