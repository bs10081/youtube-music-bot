import type { LyricLine } from "../types/index.ts";

/**
 * 解析標準 LRC（支援單行多時間戳如 [00:12.00][01:45.00]副歌 與 1~3 位毫秒精度）。
 */
export function parseLrc(lrc: string): LyricLine[] {
  const lines: LyricLine[] = [];
  const tagRegex = /\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\]/g;

  for (const rawLine of lrc.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const times: number[] = [];
    let match: RegExpExecArray | null;
    tagRegex.lastIndex = 0;
    while ((match = tagRegex.exec(trimmed)) !== null) {
      const minutes = parseInt(match[1]!, 10);
      const seconds = parseInt(match[2]!, 10);
      const msRaw = match[3] ?? "0";
      const millis = parseInt(msRaw.padEnd(3, "0").slice(0, 3), 10);
      times.push(minutes * 60 + seconds + millis / 1000);
    }

    if (times.length === 0) continue;
    const text = trimmed.replace(tagRegex, "").trim();
    for (const time of times) {
      lines.push({ time, text });
    }
  }

  return lines.sort((a, b) => a.time - b.time);
}

/**
 * 將 LyricLine[] 反向序列化為 LRC 文字(music.service parseLrc 的逆運算)。
 * 輸出 [mm:ss.mmm] 三位毫秒以保留 parse 時擷取的完整精度;
 * 標準 LRC parser(含 Folia 端)接受 2 或 3 位小數。
 */
export function serializeLrc(lines: LyricLine[]): string {
  return lines
    .map((line) => {
      const totalMs = Math.round(Math.max(0, line.time) * 1000);
      const minutes = Math.floor(totalMs / 60_000);
      const seconds = Math.floor((totalMs % 60_000) / 1000);
      const millis = totalMs % 1000;
      const mm = String(minutes).padStart(2, "0");
      const ss = String(seconds).padStart(2, "0");
      const mmm = String(millis).padStart(3, "0");
      return `[${mm}:${ss}.${mmm}]${line.text}`;
    })
    .join("\n");
}
