/**
 * Local Execution Layer Gateway (`ExecutionGateway`):
 * enforces per-machine admission control synchronously before any local or remote-originated
 * side effect (`fs.writeFile`, `shell.exec`) reaches the local executor or OS sandbox.
 *
 * Evaluation order (local machine always retains final veto):
 * 1. Independent Danger Guard (`dangerGuard`, enabled by default): flags destructive commands
 *    (`rm -rf`, `sudo`, `mkfs`, `dd`, `shutdown`, curl|sh) and sensitive credential paths
 *    (`.ssh`, `.env`, `secrets`, `个人开发.md`) even under `full-allow` mode, forcing human confirmation;
 * 2. Deny list (`denyList`): unconditionally rejects explicitly banned command prefixes;
 * 3. Three-tier policy (`ask-always` | `allow-list` | `full-allow`) + `allowList` prefixes;
 * 4. Fail-closed approval callback: if human confirmation is needed and no local approver is
 *    registered (e.g. unattended server), returns `needs-confirmation` and refuses execution.
 *
 * @module @deepseek-ai/dsh-edge-hub
 */

import type {
  ExecutionApprover,
  ExecutionGateDecision,
  ExecutionGateRequest,
  ExecutionGatewayPolicy,
  ExecutionPolicyMode,
} from './types.ts'

/** Default safe read-only command prefixes permitted under `allow-list` mode. */
export const DEFAULT_EXEC_ALLOW_LIST: readonly string[] = [
  'ls',
  'dir',
  'pwd',
  'cat',
  'head',
  'tail',
  'wc',
  'rg',
  'grep',
  'find',
  'git status',
  'git log',
  'git diff',
  'echo',
]

/** Default unconditionally denied command prefixes. */
export const DEFAULT_EXEC_DENY_LIST: readonly string[] = [
  'shutdown',
  'reboot',
  'halt',
  'poweroff',
  'mkfs',
  'diskpart',
]

interface DangerRule {
  readonly name: string
  readonly pattern: RegExp
  readonly description: string
}

const DANGEROUS_COMMAND_RULES: readonly DangerRule[] = [
  {
    name: 'recursive-force-delete',
    pattern: /\brm\s+-[a-z]*[rf][a-z]*\b|\bRemove-Item\b[^\n]*-Recurse\b|\brmdir\s+\/s\b|\bdel\s+\/[fqs]/i,
    description: 'Recursive or forced file deletion',
  },
  {
    name: 'privilege-escalation',
    pattern: /(?:^|[;&|]\s*)(?:sudo|su|runas)\b/i,
    description: 'Privilege escalation command',
  },
  {
    name: 'disk-or-system-destruction',
    pattern: /\b(?:mkfs|dd\s+if=|fdisk|diskpart|format\s+[a-z]:|shutdown|reboot|halt)\b/i,
    description: 'Disk formatting or system power command',
  },
  {
    name: 'remote-pipe-exec',
    pattern: /\b(?:curl|wget|Invoke-WebRequest|iwr)\b[^\n|]*\|\s*(?:sh|bash|zsh|pwsh|powershell|iex)\b/i,
    description: 'Piping remote download directly into a shell',
  },
  {
    name: 'sensitive-credential-access',
    pattern: /(?:^|[\s"'/\\])(?:\.ssh|\.env(?:\b|\.)|secrets[/\\]|个人开发\.md)/i,
    description: 'Command references sensitive credentials or keys',
  },
]

const DANGEROUS_PATH_RULES: readonly DangerRule[] = [
  {
    name: 'sensitive-credential-path',
    pattern: /(?:^|[/\\])(?:\.ssh(?:[/\\]|$)|\.env(?:\.|$)|secrets(?:[/\\]|$)|个人开发\.md$|\.git[/\\]config$|\.zshrc$|\.bashrc$)/i,
    description: 'Target path is a sensitive credential or shell startup file',
  },
]

/**
 * Inspect an execution request against the independent danger guard rules.
 * @param request - write or shell execution request.
 * @returns triggered danger rule name and description, or undefined if clean.
 */
export function detectDangerousOperation(
  request: ExecutionGateRequest,
): { readonly name: string; readonly description: string } | undefined {
  for (const rule of DANGEROUS_PATH_RULES) {
    if (rule.pattern.test(request.targetPath)) {
      return { name: rule.name, description: rule.description }
    }
  }
  if (request.kind === 'shell.exec' && request.command !== undefined) {
    for (const rule of DANGEROUS_COMMAND_RULES) {
      if (rule.pattern.test(request.command)) {
        return { name: rule.name, description: rule.description }
      }
    }
  }
  return undefined
}

/**
 * Local Execution Layer Gateway enforcing three-tier policies, allow/deny lists,
 * an independent danger guard, and fail-closed human approval.
 */
export class ExecutionGateway {
  private policy: ExecutionGatewayPolicy
  private approver: ExecutionApprover | undefined

  constructor(initialPolicy?: Partial<ExecutionGatewayPolicy>) {
    this.policy = {
      mode: initialPolicy?.mode ?? 'allow-list',
      allowList: initialPolicy?.allowList ?? [...DEFAULT_EXEC_ALLOW_LIST],
      denyList: initialPolicy?.denyList ?? [...DEFAULT_EXEC_DENY_LIST],
      dangerGuard: initialPolicy?.dangerGuard ?? true,
    }
  }

  /** Return the active local execution gateway policy. */
  getPolicy(): ExecutionGatewayPolicy {
    return this.policy
  }

  /**
   * Update the active policy mode or lists at runtime.
   * @param patch - partial policy fields to replace.
   */
  updatePolicy(patch: Partial<ExecutionGatewayPolicy>): void {
    this.policy = {
      mode: patch.mode ?? this.policy.mode,
      allowList: patch.allowList ?? this.policy.allowList,
      denyList: patch.denyList ?? this.policy.denyList,
      dangerGuard: patch.dangerGuard ?? this.policy.dangerGuard,
    }
  }

  /**
   * Convenience helper to switch the three-tier mode (`ask-always` | `allow-list` | `full-allow`).
   * @param mode - new enforcement tier.
   */
  setMode(mode: ExecutionPolicyMode): void {
    this.policy = { ...this.policy, mode }
  }

  /**
   * Register the local human approval handler (e.g. CLI prompt or Web dialog).
   * Without a registered approver, any action requiring confirmation fails closed.
   * @param approver - async approval callback returning true to allow or false to reject.
   * @returns disposer that unregisters this approver.
   */
  registerApprover(approver: ExecutionApprover): () => void {
    this.approver = approver
    return () => {
      if (this.approver === approver) {
        this.approver = undefined
      }
    }
  }

  /**
   * Evaluate policy rules synchronously without invoking the human approver.
   * @param request - incoming execution request.
   * @returns preliminary gate decision (`allowed`, `denied`, or `needs-confirmation`).
   */
  evaluate(request: ExecutionGateRequest): ExecutionGateDecision {
    // 1. Deny list always blocks unconditionally.
    if (request.kind === 'shell.exec' && request.command !== undefined) {
      const deniedPrefix = matchCommandPrefix(request.command, this.policy.denyList)
      if (deniedPrefix !== undefined) {
        return {
          allowed: false,
          status: 'denied',
          dangerous: true,
          dangerRule: `deny-list:${deniedPrefix}`,
          reason: `Command blocked by local denyList entry "${deniedPrefix}"`,
        }
      }
    }

    // 2. Independent danger guard overrides even `full-allow` mode and `allowList`.
    if (this.policy.dangerGuard) {
      const danger = detectDangerousOperation(request)
      if (danger !== undefined) {
        return {
          allowed: false,
          status: 'needs-confirmation',
          dangerous: true,
          dangerRule: danger.name,
          reason: `Danger guard intercepted (${danger.name}): ${danger.description}`,
        }
      }
    }

    // 3. Three-tier policy mode evaluation.
    if (this.policy.mode === 'full-allow') {
      return {
        allowed: true,
        status: 'allowed',
        dangerous: false,
        reason: 'Permitted by local full-allow policy',
      }
    }

    if (this.policy.mode === 'allow-list' && request.kind === 'shell.exec' && request.command !== undefined) {
      const allowedPrefix = matchCommandPrefix(request.command, this.policy.allowList)
      if (allowedPrefix !== undefined) {
        return {
          allowed: true,
          status: 'allowed',
          dangerous: false,
          reason: `Permitted by local allowList entry "${allowedPrefix}"`,
        }
      }
    }

    return {
      allowed: false,
      status: 'needs-confirmation',
      dangerous: false,
      reason: `Local execution policy "${this.policy.mode}" requires operator approval for ${request.kind}`,
    }
  }

  /**
   * Authorize an execution request, consulting the registered local approver when confirmation is required.
   * Fails closed (`needs-confirmation`) when no local approver is mounted.
   * @param request - incoming write or shell execution request.
   * @returns final authorization decision.
   */
  async authorize(request: ExecutionGateRequest): Promise<ExecutionGateDecision> {
    const initial = this.evaluate(request)
    if (initial.allowed || initial.status === 'denied') {
      return initial
    }

    if (this.approver === undefined) {
      return initial
    }

    try {
      const approved = await this.approver({
        ...request,
        dangerous: initial.dangerous,
        ...(initial.dangerRule === undefined ? {} : { dangerRule: initial.dangerRule }),
        reason: initial.reason,
      })
      if (approved) {
        return {
          allowed: true,
          status: 'allowed',
          dangerous: initial.dangerous,
          ...(initial.dangerRule === undefined ? {} : { dangerRule: initial.dangerRule }),
          reason: `Approved by local operator (${initial.reason})`,
        }
      }
      return {
        allowed: false,
        status: 'denied',
        dangerous: initial.dangerous,
        ...(initial.dangerRule === undefined ? {} : { dangerRule: initial.dangerRule }),
        reason: `Rejected by local operator (${initial.reason})`,
      }
    } catch (err: unknown) {
      return {
        allowed: false,
        status: 'denied',
        dangerous: initial.dangerous,
        ...(initial.dangerRule === undefined ? {} : { dangerRule: initial.dangerRule }),
        reason: `Local approver failed closed: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }
}

function matchCommandPrefix(command: string, prefixes: readonly string[]): string | undefined {
  const normalized = command.trim().toLowerCase()
  if (normalized === '') return undefined
  for (const raw of prefixes) {
    const prefix = raw.trim().toLowerCase()
    if (prefix === '') continue
    if (normalized === prefix || normalized.startsWith(`${prefix} `) || normalized.startsWith(`${prefix}\t`)) {
      return raw
    }
  }
  return undefined
}
