import type { SearchResult, Track } from "../types/index.ts";
import { getMusicService } from "./music.service.ts";
import { getQueueService } from "./queue.service.ts";
import { getDiscoverService } from "./discover.service.ts";

export interface AgentToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export interface AgentToolExecutionResult {
  ok: boolean;
  summary: string;
  data?: unknown;
  error?: string;
}

export const AGENT_TOOL_DEFINITIONS: AgentToolDefinition[] = [
  {
    name: "music_now_playing",
    description:
      "Get the current SONA Music Room playback state: active track, playing/paused state, position, duration, volume, radio mode, queue count, and web audio live broadcast status.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "music_search",
    description:
      "Search YouTube Music tracks, albums, playlists, or YouTube URLs.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search keywords, song title, artist, or YouTube URL",
        },
        limit: {
          type: "number",
          description: "Maximum number of results (1-20, default 8)",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "music_play",
    description:
      "Search and immediately play/queue a song (or launch an infinite Mix starting from it) in the SONA Music Room.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Song title / artist query or YouTube URL",
        },
        videoId: {
          type: "string",
          description: "Optional exact YouTube videoId (skips search if provided)",
        },
        mix: {
          type: "boolean",
          description:
            "If true, replaces queue with a related Mix seeded by this track and starts playing immediately",
        },
        requestedBy: {
          type: "string",
          description: "Optional requester display name (defaults to AI Agent)",
        },
      },
    },
  },
  {
    name: "music_queue_add",
    description:
      "Append a track to the playback queue by search query or videoId.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Song title / artist query or YouTube URL",
        },
        videoId: {
          type: "string",
          description: "Optional exact YouTube videoId",
        },
        requestedBy: {
          type: "string",
          description: "Optional requester display name",
        },
      },
    },
  },
  {
    name: "music_queue_list",
    description: "List the currently playing track and upcoming queue.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "music_queue_reorder",
    description: "Move a queued track from fromIndex to toIndex (0-based).",
    inputSchema: {
      type: "object",
      properties: {
        fromIndex: { type: "number" },
        toIndex: { type: "number" },
      },
      required: ["fromIndex", "toIndex"],
    },
  },
  {
    name: "music_queue_clear",
    description: "Clear all upcoming tracks from the queue.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "music_control",
    description:
      "Control room playback: play, pause, resume, toggle, skip, seek (value in seconds), or volume (value 0-100).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["play", "pause", "resume", "toggle", "skip", "seek", "volume"],
        },
        value: {
          type: "number",
          description:
            "Required for seek (seconds >= 0) or volume (0 to 100)",
        },
      },
      required: ["action"],
    },
  },
  {
    name: "music_radio",
    description:
      "Enable, disable, or toggle infinite YouTube Music Radio autoplay.",
    inputSchema: {
      type: "object",
      properties: {
        enabled: {
          type: "boolean",
          description: "True to enable, false to disable; omit to toggle",
        },
      },
    },
  },
  {
    name: "music_artist",
    description: "Resolve and inspect an artist's profile and top tracks.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Artist name to search/resolve" },
        artistId: {
          type: "string",
          description: "Optional exact YouTube Music artist channel/browse ID",
        },
      },
    },
  },
];

function extractTrackFromSearch(results: SearchResult[]): Track | null {
  for (const item of results) {
    if (item.kind === "track" && item.track) {
      return item.track;
    }
  }
  return null;
}

function buildRequester(actorName?: string): Track["requestedBy"] {
  const name = actorName?.trim() || "AI Agent";
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 24);
  return {
    profileId: `agent:${slug || "bot"}`,
    profileName: name,
  };
}

async function resolveTrackArg(args: {
  query?: unknown;
  videoId?: unknown;
}): Promise<Track | null> {
  const musicService = getMusicService();
  const videoId = typeof args.videoId === "string" ? args.videoId.trim() : "";
  const query = typeof args.query === "string" ? args.query.trim() : "";

  if (videoId) {
    const byUrl = await musicService.search(
      `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`,
      3,
    );
    const match = extractTrackFromSearch(byUrl);
    if (match) return match;
  }

  if (query) {
    const results = await musicService.search(query, 8);
    return extractTrackFromSearch(results);
  }

  return null;
}

export async function executeAgentTool(
  toolName: string,
  rawArgs: Record<string, unknown> = {},
  defaultActorName: string = "AI Agent",
): Promise<AgentToolExecutionResult> {
  const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
  const queueService = getQueueService();
  const musicService = getMusicService();
  const actorName =
    typeof args.requestedBy === "string" && args.requestedBy.trim()
      ? args.requestedBy.trim()
      : defaultActorName;

  try {
    switch (toolName) {
      case "music_now_playing": {
        const state = queueService.getState();
        const summary = state.currentTrack
          ? `${state.isPlaying ? "Playing" : "Paused"}: "${state.currentTrack.title}" by ${state.currentTrack.artist} (${Math.floor(state.position)}s / ${Math.floor(state.duration)}s), Volume ${state.volume}%, Queue: ${state.queue.length}, Radio: ${state.radioEnabled ? "ON" : "OFF"}`
          : `Idle (no track playing). Queue: ${state.queue.length}, Radio: ${state.radioEnabled ? "ON" : "OFF"}`;
        return {
          ok: true,
          summary,
          data: {
            isPlaying: state.isPlaying,
            currentTrack: state.currentTrack,
            position: state.position,
            duration: state.duration,
            volume: state.volume,
            radioEnabled: state.radioEnabled,
            queueLength: state.queue.length,
            webAudio: state.webAudio,
          },
        };
      }

      case "music_search": {
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (!query) {
          return { ok: false, summary: "Missing query", error: "query is required" };
        }
        const limitRaw = typeof args.limit === "number" ? args.limit : 8;
        const limit = Math.max(1, Math.min(20, Math.round(limitRaw)));
        const results = await musicService.search(query, limit);
        const simplified = results.slice(0, limit).map((r) => ({
          kind: r.kind,
          id: r.id,
          title: r.title,
          artist: r.artist,
          duration: r.kind === "track" ? r.duration : undefined,
          videoId: r.kind === "track" ? r.track.videoId : undefined,
        }));
        return {
          ok: true,
          summary: `Found ${simplified.length} results for "${query}".`,
          data: simplified,
        };
      }

      case "music_play": {
        const track = await resolveTrackArg(args);
        if (!track) {
          return {
            ok: false,
            summary: "No matching track found",
            error: "Provide a valid query or videoId that matches a track",
          };
        }

        const requester = buildRequester(actorName);
        const trackWithRequester: Track = {
          ...track,
          requestedBy: requester,
          queueOrigin: args.mix ? "mix" : "manual",
        };

        try {
          getDiscoverService().recordTrackRequests([trackWithRequester]);
        } catch {
          // Non-critical analytics
        }

        if (args.mix === true) {
          const mixTracks = await queueService.createMixFromTrack(
            trackWithRequester,
            { requestedBy: requester },
          );
          return {
            ok: true,
            summary: `Started Mix from "${track.title}" by ${track.artist} (${mixTracks.length} tracks queued).`,
            data: { track: trackWithRequester, mixCount: mixTracks.length },
          };
        }

        const stateBefore = queueService.getState();
        queueService.addToQueue(trackWithRequester);
        // If another track is currently playing, move newly added track to the front and skip to it so "music_play" truly plays now
        if (stateBefore.currentTrack) {
          const updated = queueService.getState();
          const insertedIndex = updated.queue.length - 1;
          if (insertedIndex > 0) {
            queueService.reorderQueue(insertedIndex, 0);
          }
          queueService.skip();
        }

        return {
          ok: true,
          summary: `Now playing "${track.title}" by ${track.artist}.`,
          data: { track: trackWithRequester },
        };
      }

      case "music_queue_add": {
        const track = await resolveTrackArg(args);
        if (!track) {
          return {
            ok: false,
            summary: "No matching track found",
            error: "Provide a valid query or videoId",
          };
        }
        const trackWithRequester: Track = {
          ...track,
          requestedBy: buildRequester(actorName),
          queueOrigin: "manual",
        };
        try {
          getDiscoverService().recordTrackRequests([trackWithRequester]);
        } catch {
          // Non-critical
        }
        queueService.addToQueue(trackWithRequester);
        const queueLength = queueService.getState().queue.length;
        return {
          ok: true,
          summary: `Queued "${track.title}" by ${track.artist} (queue length: ${queueLength}).`,
          data: { track: trackWithRequester, queueLength },
        };
      }

      case "music_queue_list": {
        const state = queueService.getState();
        return {
          ok: true,
          summary: `Current: ${state.currentTrack?.title ?? "None"} | Upcoming: ${state.queue.length} track(s).`,
          data: {
            currentTrack: state.currentTrack,
            queue: state.queue.map((t, index) => ({
              index,
              videoId: t.videoId,
              title: t.title,
              artist: t.artist,
              duration: t.duration,
              requestedBy: t.requestedBy?.profileName,
            })),
          },
        };
      }

      case "music_queue_reorder": {
        const fromIndex = Number(args.fromIndex);
        const toIndex = Number(args.toIndex);
        if (!Number.isInteger(fromIndex) || !Number.isInteger(toIndex)) {
          return {
            ok: false,
            summary: "Invalid indices",
            error: "fromIndex and toIndex must be integers",
          };
        }
        queueService.reorderQueue(fromIndex, toIndex);
        return {
          ok: true,
          summary: `Moved queue item ${fromIndex} -> ${toIndex}.`,
        };
      }

      case "music_queue_clear": {
        queueService.clearQueue();
        return { ok: true, summary: "Cleared upcoming queue." };
      }

      case "music_control": {
        const action = typeof args.action === "string" ? args.action.trim().toLowerCase() : "";
        switch (action) {
          case "play":
          case "resume":
            queueService.play();
            return { ok: true, summary: "Resumed playback." };
          case "pause":
            queueService.pause();
            return { ok: true, summary: "Paused playback." };
          case "toggle":
            queueService.togglePlayPause();
            return { ok: true, summary: "Toggled play/pause." };
          case "skip":
            queueService.skip();
            return { ok: true, summary: "Skipped to next track." };
          case "seek": {
            const seconds = Number(args.value);
            if (!Number.isFinite(seconds) || seconds < 0) {
              return {
                ok: false,
                summary: "Invalid seek value",
                error: "value must be a non-negative number in seconds",
              };
            }
            queueService.seekTo(seconds);
            return { ok: true, summary: `Seeked to ${Math.round(seconds)}s.` };
          }
          case "volume": {
            const volume = Number(args.value);
            if (!Number.isFinite(volume) || volume < 0 || volume > 100) {
              return {
                ok: false,
                summary: "Invalid volume",
                error: "value must be between 0 and 100",
              };
            }
            queueService.setVolume(Math.round(volume));
            return {
              ok: true,
              summary: `Volume set to ${Math.round(volume)}%.`,
            };
          }
          default:
            return {
              ok: false,
              summary: `Unsupported control action "${action}"`,
              error:
                "action must be one of play, pause, resume, toggle, skip, seek, volume",
            };
        }
      }

      case "music_radio": {
        if (typeof args.enabled === "boolean") {
          if (args.enabled) queueService.enableRadio();
          else queueService.disableRadio();
        } else {
          queueService.toggleRadio();
        }
        const enabled = queueService.getState().radioEnabled;
        return {
          ok: true,
          summary: `Infinite radio is now ${enabled ? "ON" : "OFF"}.`,
          data: { radioEnabled: enabled },
        };
      }

      case "music_artist": {
        const artistId =
          typeof args.artistId === "string" ? args.artistId.trim() : "";
        const name = typeof args.name === "string" ? args.name.trim() : "";
        const details = artistId
          ? await musicService.getArtistDetails(artistId)
          : name
            ? await musicService.resolveArtistByName(name)
            : null;
        if (!details) {
          return {
            ok: false,
            summary: "Artist not found",
            error: "Provide a valid artist name or artistId",
          };
        }
        return {
          ok: true,
          summary: `Artist "${details.name}" (${details.sections.length} sections).`,
          data: details,
        };
      }

      default:
        return {
          ok: false,
          summary: `Unknown tool "${toolName}"`,
          error: `Unknown tool: ${toolName}`,
        };
    }
  } catch (error) {
    return {
      ok: false,
      summary: `Tool "${toolName}" failed`,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface ParsedTextMusicCommand {
  joinCode?: string;
  tool?: string;
  args?: Record<string, unknown>;
  isHelp?: boolean;
}

/**
 * Parses either structured JSON or human/agent slash commands sent over Tokenbar A2A.
 * Treats all input strictly as untrusted data — never evaluates code or shell commands.
 */
export function parseTextMusicCommand(rawBody: string): ParsedTextMusicCommand {
  const trimmed = rawBody.trim();
  if (!trimmed) return {};

  // 1. Try structured JSON first
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const joinCode =
        typeof parsed.join_code === "string"
          ? parsed.join_code.trim().toUpperCase()
          : typeof parsed.joinCode === "string"
            ? parsed.joinCode.trim().toUpperCase()
            : undefined;

      if (typeof parsed.tool === "string" && parsed.tool.trim()) {
        return {
          joinCode,
          tool: parsed.tool.trim(),
          args:
            parsed.args && typeof parsed.args === "object"
              ? (parsed.args as Record<string, unknown>)
              : {},
        };
      }

      if (typeof parsed.action === "string" && parsed.action.trim()) {
        const action = parsed.action.trim().toLowerCase();
        if (action === "play" || action === "mix") {
          return {
            joinCode,
            tool: "music_play",
            args: {
              query: parsed.query,
              videoId: parsed.videoId,
              mix: action === "mix" || parsed.mix === true,
              requestedBy: parsed.requestedBy,
            },
          };
        }
        if (action === "queue" || action === "add") {
          return {
            joinCode,
            tool: "music_queue_add",
            args: {
              query: parsed.query,
              videoId: parsed.videoId,
              requestedBy: parsed.requestedBy,
            },
          };
        }
        if (action === "search") {
          return {
            joinCode,
            tool: "music_search",
            args: { query: parsed.query, limit: parsed.limit },
          };
        }
        if (action === "now" || action === "status") {
          return { joinCode, tool: "music_now_playing", args: {} };
        }
        if (action === "radio") {
          return {
            joinCode,
            tool: "music_radio",
            args: { enabled: parsed.enabled },
          };
        }
        if (
          ["pause", "resume", "toggle", "skip", "seek", "volume"].includes(
            action,
          )
        ) {
          return {
            joinCode,
            tool: "music_control",
            args: { action, value: parsed.value ?? parsed.volume ?? parsed.position },
          };
        }
      }

      if (joinCode) {
        return { joinCode };
      }
    } catch {
      // Fall through to text command parsing
    }
  }

  // 2. Extract optional SONA-XXXX join code or `/join <CODE>`
  let remaining = trimmed;
  let joinCode: string | undefined;

  const joinPrefixMatch = remaining.match(/^\/join\s+([A-Za-z0-9_-]{4,32})(?:\s+([\s\S]*))?$/i);
  if (joinPrefixMatch) {
    joinCode = joinPrefixMatch[1]!.trim().toUpperCase();
    remaining = (joinPrefixMatch[2] || "").trim();
  } else {
    const inlineCodeMatch = remaining.match(/\b(SONA-[A-Z0-9]{4,8})\b/i);
    if (inlineCodeMatch) {
      joinCode = inlineCodeMatch[1]!.toUpperCase();
      remaining = remaining.replace(inlineCodeMatch[0], "").trim();
    }
  }

  if (!remaining) {
    return { joinCode };
  }

  // 3. Parse slash command
  const cmdMatch = remaining.match(/^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/);
  if (!cmdMatch) {
    return { joinCode };
  }

  const cmd = cmdMatch[1]!.toLowerCase();
  const argText = (cmdMatch[2] || "").trim();

  switch (cmd) {
    case "help":
      return { joinCode, isHelp: true };
    case "now":
    case "status":
      return { joinCode, tool: "music_now_playing", args: {} };
    case "list":
      return { joinCode, tool: "music_queue_list", args: {} };
    case "search":
      return { joinCode, tool: "music_search", args: { query: argText } };
    case "play": {
      const wantsMix = /\s--mix\b/i.test(argText);
      const query = argText.replace(/\s--mix\b/gi, "").trim();
      if (!query) {
        return { joinCode, tool: "music_control", args: { action: "play" } };
      }
      return {
        joinCode,
        tool: "music_play",
        args: { query, mix: wantsMix },
      };
    }
    case "mix":
      return {
        joinCode,
        tool: "music_play",
        args: { query: argText, mix: true },
      };
    case "queue":
    case "add":
      if (!argText) {
        return { joinCode, tool: "music_queue_list", args: {} };
      }
      return { joinCode, tool: "music_queue_add", args: { query: argText } };
    case "skip":
    case "next":
      return { joinCode, tool: "music_control", args: { action: "skip" } };
    case "pause":
      return { joinCode, tool: "music_control", args: { action: "pause" } };
    case "resume":
      return { joinCode, tool: "music_control", args: { action: "resume" } };
    case "toggle":
      return { joinCode, tool: "music_control", args: { action: "toggle" } };
    case "volume":
    case "vol":
      return {
        joinCode,
        tool: "music_control",
        args: { action: "volume", value: Number(argText) },
      };
    case "seek":
      return {
        joinCode,
        tool: "music_control",
        args: { action: "seek", value: Number(argText) },
      };
    case "radio": {
      const lower = argText.toLowerCase();
      const enabled =
        lower === "on" || lower === "true" || lower === "1"
          ? true
          : lower === "off" || lower === "false" || lower === "0"
            ? false
            : undefined;
      return { joinCode, tool: "music_radio", args: { enabled } };
    }
    case "clear":
      return { joinCode, tool: "music_queue_clear", args: {} };
    case "artist":
      return { joinCode, tool: "music_artist", args: { name: argText } };
    default:
      return { joinCode };
  }
}
