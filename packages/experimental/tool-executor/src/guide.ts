/** How the tools work together; the per-tool descriptions cover the rest. */

import { homedir, hostname } from 'node:os'
import { SHELL, shellDescription } from './platform.ts'

/**
 * Describe the executor to a caller that has never seen it.
 * @returns plain text, sent with the tool list.
 */
export const guide = (): string => [
  `These tools act on the machine ${hostname()} (${process.platform}, home ${homedir()}) with all rights of its user. Paths are absolute.`,
  'Files: read returns a version. Pass it to write or edit to change that file; the change is refused when the file changed since. Omit it only to create a file.',
  `Commands: ${SHELL} starts a job in ${shellDescription()} and returns at once. Pass wait_ms to get the output of a short command in the same reply. A job goes on when the wait ends or the connection is lost; read it later with job_output and its id. Choose the id yourself and a repeated call never runs the command twice.`,
  'Programs that ask questions: start them with tty: true and wait_ms, then answer with job_input and wait_ms. Both return the screen once it stops changing. Look again with job_output, screen: true. Stop the program with job_kill when you are done.',
  'Passwords: the machine does not store what job_input types. Ask the person before typing one, and never put it in a command or a file.',
  'Images: read_image returns the original file. To only look at a large image, pass compress with max_side 1600.',
].join('\n')
