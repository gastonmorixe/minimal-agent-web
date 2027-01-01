/**
 * The tool executor of one web session, for the live model of the session.
 *
 * A host tool executor is made for one model: the provider and the model id
 * set the media (vision) context of the tools (`host.toolExecutorFor`). Two
 * providers can have the same model id with different image limits. A session
 * can change its target at any time (`RuntimeBackend.setTarget`). An executor
 * that was made one time, at the open of the session, would keep the media
 * context of the first model.
 *
 * This executor keeps one host executor for each provider and model that the
 * session used, and runs each tool call on the executor of the target that is
 * live at that time. The backend sets {@link LiveToolExecutor.target} from the
 * target-change event of the session's own core. It reads no process-wide
 * state, so one session never changes the tools of an other session.
 *
 * All the host executors of a session get the one Read record of the session
 * (`FileTrackingStore`). So a Read before a target change still permits an
 * `Edit` or a `Write` after it, and a Read of an other session never does.
 *
 * Core reads two safety members on the executor of a session, so this wrapper
 * must have them. Without them, a model that repeats a failed call sends paid
 * requests with no limit:
 *
 * - `refusesFaultyInput`: the live host executor makes the error result of a
 *   call with broken arguments, and its repeat breaker counts that call.
 * - `repeatBreaker`: see {@link LiveToolExecutor.repeatBreaker}.
 *
 * @module backend/live-tool-executor
 */

import type { FileTrackingStore } from "@minimal-agent/core/host-kit/file-tracking-store"
import type { BootedHost } from "@minimal-agent/core/host-kit/host-boot"
import type { ToolExecutorAdapter } from "@minimal-agent/core/host-kit/tool-executor-adapter"
import type { ToolExecutor } from "@minimal-agent/core/sdk/ports"

/** The part of a session target that selects the media context of the tools. */
export interface ToolTarget {
  model: string
  providerId?: string | undefined
}

/** The part of the repeat breaker that the agent loop of core reads. */
type Breaker = Pick<ToolExecutorAdapter["repeatBreaker"], "tripped" | "reset">

/** True when `executor` has a repeat breaker. The `ToolExecutor` port does not declare it. */
function hasBreaker(executor: object): executor is { repeatBreaker: Breaker } {
  if (!("repeatBreaker" in executor)) return false
  const breaker = executor.repeatBreaker
  return (
    typeof breaker === "object" &&
    breaker !== null &&
    "tripped" in breaker &&
    typeof breaker.tripped === "function" &&
    "reset" in breaker &&
    typeof breaker.reset === "function"
  )
}

/** A {@link ToolExecutor} that follows the live model of one session. */
export class LiveToolExecutor implements ToolExecutor {
  /** The live target of the session. The backend sets it after each target change. */
  target: ToolTarget
  private readonly byTarget = new Map<string, ToolExecutor>()

  /**
   * The repeat breaker of the session: the breakers of all the host executors
   * that this session used, the live one included. Each host executor counts
   * its own calls, so after a target change the new one starts at zero.
   *
   * - `tripped` reads all of them. The target can change after the call that
   *   trips a breaker and before core reads it, and that stop must not be lost.
   * - `reset` clears all of them, so no count of an earlier run stays on an
   *   executor that is not live. A target change does not reset: changes to and
   *   fro would then remove the limit.
   */
  readonly repeatBreaker: Breaker = {
    tripped: () => {
      for (const breaker of this.breakers()) {
        const trip = breaker.tripped()
        if (trip !== null) return trip
      }
      return null
    },
    reset: () => {
      for (const breaker of this.breakers()) breaker.reset()
    },
  }

  /** Create the executor, with the host executor of the first target. */
  constructor(
    private readonly host: Pick<BootedHost, "toolExecutorFor">,
    target: ToolTarget,
    private readonly fileTrackingStore: FileTrackingStore,
  ) {
    this.target = target
    this.current()
  }

  /** Whether the executor of the live model makes the error result of a call with broken arguments. */
  get refusesFaultyInput(): boolean {
    return this.current().refusesFaultyInput === true
  }

  /** Run one tool call on the executor of the live model. */
  execute(...args: Parameters<ToolExecutor["execute"]>): ReturnType<ToolExecutor["execute"]> {
    return this.current().execute(...args)
  }

  private breakers(): Breaker[] {
    return [...this.byTarget.values()].flatMap((e) => (hasBreaker(e) ? [e.repeatBreaker] : []))
  }

  private current(): ToolExecutor {
    const { model, providerId } = this.target
    const key = JSON.stringify([providerId, model])
    let executor = this.byTarget.get(key)
    if (executor === undefined) {
      executor = this.host.toolExecutorFor(model, {
        fileTrackingStore: this.fileTrackingStore,
        ...(providerId === undefined ? {} : { providerId }),
      })
      this.byTarget.set(key, executor)
    }
    return executor
  }
}
