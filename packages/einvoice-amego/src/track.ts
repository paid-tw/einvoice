import type { AmegoResponse } from "./client.js";
import { TRACK_CATEGORY, TRACK_STATUS } from "./endpoints.js";

export interface AmegoAutoTrackLeafSummary {
  code: string;
  start: string;
  end: string;
  now: string;
  trackApiCode: string;
  remaining: number;
}

export interface AmegoAutoTrackSummary {
  remaining: number;
  tracks: AmegoAutoTrackLeafSummary[];
}

interface RawTrackNode {
  category?: unknown;
  code?: unknown;
  start?: unknown;
  end?: unknown;
  now?: unknown;
  status?: unknown;
  TrackApiCode?: unknown;
  data?: unknown;
}

function collectLeafNodes(nodes: unknown, out: RawTrackNode[]): void {
  if (!Array.isArray(nodes)) return;
  for (const item of nodes) {
    if (typeof item !== "object" || item === null) continue;
    const node = item as RawTrackNode;
    if (Array.isArray(node.data)) {
      collectLeafNodes(node.data, out);
    } else {
      out.push(node);
    }
  }
}

/**
 * Summarize remaining numbers from `/json/track_all` for in-use auto-numbered
 * tracks (`category === 1`, `status === 1`). By default only counts the default
 * pool (`TrackApiCode === ""`) so named pools aren't double-counted.
 */
export function summarizeAutoTrackRemaining(
  trackAllResponse: AmegoResponse | { data?: unknown },
  opts?: { trackApiCode?: string },
): AmegoAutoTrackSummary {
  const targetPool = opts?.trackApiCode ?? "";
  const leaves: RawTrackNode[] = [];
  collectLeafNodes(trackAllResponse.data, leaves);

  const tracks: AmegoAutoTrackLeafSummary[] = [];
  let remainingTotal = 0;

  for (const leaf of leaves) {
    if (Number(leaf.category) !== TRACK_CATEGORY.AUTO) continue;
    if (Number(leaf.status) !== TRACK_STATUS.IN_USE) continue;
    const trackApiCode = String(leaf.TrackApiCode ?? "");
    if (trackApiCode !== targetPool) continue;

    const start = Number(leaf.start);
    const end = Number(leaf.end);
    const nowStr = leaf.now == null ? "" : String(leaf.now).trim();
    const remaining =
      nowStr === "" ? Math.max(0, end - start + 1) : Math.max(0, end - Number(nowStr));

    tracks.push({
      code: String(leaf.code ?? ""),
      start: String(leaf.start ?? ""),
      end: String(leaf.end ?? ""),
      now: nowStr,
      trackApiCode,
      remaining,
    });
    remainingTotal += remaining;
  }

  return { remaining: remainingTotal, tracks };
}
