/** Caller-visible failures of the executor protocol. */

/** Stable error identities returned as `error.code`. */
export type ExecutorErrorCode =
  | 'INVALID_INPUT'
  | 'UNKNOWN_TOOL'
  | 'UNKNOWN_JOB'
  | 'JOB_ID_CONFLICT'
  | 'VERSION_REQUIRED'
  | 'VERSION_CONFLICT'
  | 'LAUNCH_FAILED'

/** A request the executor refused; the tool did not take effect unless the message says otherwise. */
export class ExecutorError extends Error {
  /**
   * @param code - stable identity callers can branch on.
   * @param message - what was refused and what the caller can do.
   */
  constructor(readonly code: ExecutorErrorCode, message: string) {
    super(message)
    this.name = 'ExecutorError'
  }
}
