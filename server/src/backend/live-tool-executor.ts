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
 * @module backend/live-tool-executor
 */

import type { BootedHost } from "@minimal-agent/core/host-kit/host-boot"
import type { ToolExecutor } from "@minimal-agent/core/sdk/ports"

/** The part of a session target that selects the media context of the tools. */
export interface ToolTarget {
  model: string
  providerId?: string | undefined
}

/** A {@link ToolExecutor} that follows the live model of one session. */
export class LiveToolExecutor implements ToolExecutor {
  /** The live target of the session. The backend sets it after each target change. */
  target: ToolTarget
  private readonly byTarget = new Map<string, ToolExecutor>()

  /** Create the executor, with the host executor of the first target. */
  constructor(
    private readonly host: Pick<BootedHost, "toolExecutorFor">,
    target: ToolTarget,
  ) {
    this.target = target
    this.current()
  }

  /** Run one tool call on the executor of the live model. */
  execute(...args: Parameters<ToolExecutor["execute"]>): ReturnType<ToolExecutor["execute"]> {
    return this.current().execute(...args)
  }

  private current(): ToolExecutor {
    const { model, providerId } = this.target
    const key = JSON.stringify([providerId, model])
    let executor = this.byTarget.get(key)
    if (executor === undefined) {
      executor = this.host.toolExecutorFor(model, providerId === undefined ? {} : { providerId })
      this.byTarget.set(key, executor)
    }
    return executor
  }
}
