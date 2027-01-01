/**
 * Labels for core status phase codes (`sending`, `receiving`, `running_tool`,
 * `retrying`, `waiting_for_quota`, `waiting_for_host`). Core sends codes
 * only (`@minimal-agent/core/sdk/events`'s `StatusPhase`); the frontend owns
 * the words. Unknown codes show as they are, so a new phase still renders.
 *
 * @module chat/status-text
 */

import type { StatusData, ToolProgressData } from "@/api/types.ts"

const reasons = { rate_limit: "Rate limit", outage: "Outage", network: "Network error" }

/** Keep only retry labels for this turn. A null update ends the turn. */
export function toolRetries(
  current: ReadonlyMap<string, string>,
  update: ToolProgressData | null,
): Map<string, string> {
  if (update === null) return new Map()
  const next = new Map(current)
  const { callId, progress } = update
  if (progress.phase === "running") next.delete(callId)
  else next.set(callId, `${reasons[progress.reason]}, retry ${progress.retry}`)
  return next
}

function seconds(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${Math.round(ms / 100) / 10}s`
}

/** One line for a status part. */
export function statusText(status: StatusData): string {
  switch (status.phase) {
    case "sending":
      return "Sending the request"
    case "receiving":
      return "Writing"
    case "running_tool":
      return status.toolName === undefined ? "Running a tool" : `Running ${status.toolName}`
    case "retrying": {
      const wait = status.nextDelayMs === undefined ? "" : ` in ${seconds(status.nextDelayMs)}`
      const why = status.detail === "empty_reply" ? "the server sent an empty reply" : status.cause
      const cause = why === undefined ? "" : ` (${why})`
      return `Retrying${wait}, attempt ${(status.attempt ?? 0) + 1}${cause}`
    }
    case "waiting_for_quota":
      return status.resetAt === undefined
        ? "Waiting for the quota to reset"
        : `Waiting for the quota to reset at ${new Date(status.resetAt).toLocaleTimeString()}`
    case "waiting_for_host":
      return "Paused: waiting for the host"
    default:
      return status.phase
  }
}
