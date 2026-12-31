/** Caller-visible failures of the executor protocol. */

import { HarnessError } from '@deepseek-ai/dsh-error'

/** Stable error identities returned as `error.code`. */
export type ExecutorErrorCode =
  | 'INVALID_INPUT'
  | 'UNKNOWN_TOOL'
  | 'UNKNOWN_JOB'
  | 'JOB_ID_CONFLICT'
  | 'JOB_NOT_RUNNING'
  | 'INPUT_ID_CONFLICT'
  | 'INPUT_UNCONFIRMED'
  | 'VERSION_REQUIRED'
  | 'VERSION_CONFLICT'
  | 'RESULT_TOO_LARGE'
  | 'LAUNCH_FAILED'

/** A request the executor refused; the tool did not take effect unless the message says otherwise. */
export class ExecutorError extends HarnessError {
  declare readonly code: ExecutorErrorCode

  /**
   * @param code - stable identity callers can branch on.
   * @param message - what was refused and what the caller can do.
   */
  constructor(code: ExecutorErrorCode, message: string) {
    super(message, code)
  }
}
