import { orchestrationOf } from './types.js';
import type { HarnessAdapter, HarnessRole } from './types.js';

export const HARNESS_ROLES: readonly HarnessRole[] = [
  'implementer',
  'reviewer',
  'orchestrator',
];
export interface RoleEligibility {
  eligible: boolean;
  /** True only when allowUnsandboxed is what makes the role eligible. */
  unsandboxed: boolean;
  reason: string;
}
/** Work kinds map to roles: classify and implement write, review reads. */
export function roleOfWork(
  kind: 'classify' | 'implement' | 'review',
): HarnessRole {
  return kind === 'review' ? 'reviewer' : 'implementer';
}
/**
 * Which roles a harness may take (plan §2, §7, §8). The adapter's own `roles`
 * list is a hard limit that no product setting lifts (Antigravity is reviewer
 * only). Within it: an implementer must be sandboxed, a reviewer read-only
 * enforced; `allowUnsandboxed` lifts only those two. An orchestrator or child
 * must be sandboxed and have passed the slice 8 spike (`canOrchestrate`), and
 * nothing lifts that.
 */
export function roleEligibility(
  adapter: HarnessAdapter,
  role: HarnessRole,
  opts: { allowUnsandboxed?: boolean } = {},
): RoleEligibility {
  const no = (reason: string): RoleEligibility => ({
    eligible: false,
    unsandboxed: false,
    reason,
  });
  if (adapter.roles && !adapter.roles.includes(role))
    return no(
      `Harness ${adapter.id} is ${adapter.roles.join(' and ')} only; it cannot run as ${role}`,
    );
  if (role === 'orchestrator') {
    if (!adapter.sandbox.sandboxed)
      return no(
        `Harness ${adapter.id} is not sandboxed; it cannot orchestrate`,
      );
    const orchestration = orchestrationOf(adapter);
    return orchestration.canOrchestrate
      ? { eligible: true, unsandboxed: false, reason: 'sandboxed orchestrator' }
      : no(`Harness ${adapter.id} cannot orchestrate (${orchestration.note})`);
  }
  const enforced =
    role === 'reviewer'
      ? adapter.sandbox.readOnlyEnforced
      : adapter.sandbox.sandboxed;
  if (enforced)
    return {
      eligible: true,
      unsandboxed: false,
      reason: role === 'reviewer' ? 'read-only enforced' : 'sandboxed',
    };
  const missing = role === 'reviewer' ? 'read-only enforced' : 'sandboxed';
  return opts.allowUnsandboxed === true
    ? {
        eligible: true,
        unsandboxed: true,
        reason: `not ${missing}; allowed by allowUnsandboxed`,
      }
    : no(
        `Harness ${adapter.id} is not ${missing}; product requires allowUnsandboxed: true`,
      );
}
/** Every role at once, for status views and tests. */
export function eligibleRoles(
  adapter: HarnessAdapter,
  opts: { allowUnsandboxed?: boolean } = {},
): Record<HarnessRole, RoleEligibility> {
  return Object.fromEntries(
    HARNESS_ROLES.map((role) => [role, roleEligibility(adapter, role, opts)]),
  ) as Record<HarnessRole, RoleEligibility>;
}
/** Fails closed with the reason; call before any worktree or process exists. */
export function assertRole(
  adapter: HarnessAdapter,
  role: HarnessRole,
  opts: { allowUnsandboxed?: boolean } = {},
): void {
  const result = roleEligibility(adapter, role, opts);
  if (!result.eligible) throw new Error(result.reason);
}
/**
 * The adapter's hard role limit only, without the sandbox checks that
 * allowUnsandboxed may lift at launch. Used when work is reserved.
 */
export function assertRoleAllowed(
  adapter: HarnessAdapter,
  role: HarnessRole,
): void {
  if (adapter.roles && !adapter.roles.includes(role))
    throw new Error(roleEligibility(adapter, role).reason);
}
