import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as work from '../src/core/work.js';

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  execFileSync: vi.fn(),
}));
afterEach(() => vi.restoreAllMocks());
const member = { pid: 123, startTime: 'Wed Dec 16 10:00:00 2026' };
const output = (pid = 123, pgid = 123, state = 'S', time = member.startTime) =>
  `${pid} ${pgid} ${state} ${time}\n`;

it.each([
  'reused',
  'zombie',
  'wrong pid',
  'wrong group',
  'failed ps',
  'empty identity',
])(
  'fresh signal verification refuses %s even after an earlier alive snapshot',
  (mode) => {
    const run = vi.mocked(execFileSync);
    run.mockImplementation(() => {
      if (mode === 'failed ps') throw new Error('ps unavailable');
      return output(
        mode === 'wrong pid' ? 456 : 123,
        mode === 'wrong group' ? 456 : 123,
        mode === 'zombie' ? 'Z' : 'S',
        mode === 'reused' ? 'different incarnation' : member.startTime,
      );
    });
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    expect(
      work.signalProcess(
        {
          ...member,
          startTime: mode === 'empty identity' ? '' : member.startTime,
        },
        'SIGKILL',
        { pgid: 123 },
      ),
    ).toBe(false);
    expect(kill).not.toHaveBeenCalled();
  },
);
it('signals only after a fresh bounded per-pid verification, including escaped non-leader members', () => {
  vi.mocked(execFileSync).mockReturnValue(output());
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  expect(work.signalProcess(member, 'SIGTERM')).toBe(true);
  expect(execFileSync).toHaveBeenLastCalledWith(
    'ps',
    ['-o', 'pid=,pgid=,stat=,lstart=', '-p', '123'],
    expect.objectContaining({ timeout: 1000 }),
  );
  expect(kill).toHaveBeenLastCalledWith(123, 'SIGTERM');
  vi.mocked(execFileSync).mockReturnValue(output(123, 456));
  expect(work.signalProcess(member, 'SIGKILL', { pgid: 456 })).toBe(false);
  expect(
    work.signalProcess(member, 'SIGKILL', { pgid: 456, member: true }),
  ).toBe(true);
  expect(kill).toHaveBeenLastCalledWith(-456, 'SIGKILL');
});
it('walks only the verified holder tree and remembers escaped identities after reparenting', () => {
  const holder = { ...member, pgid: 123 };
  const snapshot = new Map([
    [123, { ...member, ppid: 1, pgid: 123 }],
    [124, { ...member, pid: 124, ppid: 123, pgid: 123 }],
    [125, { ...member, pid: 125, ppid: 124, pgid: 125 }],
    [126, { ...member, pid: 126, ppid: 125, pgid: 125 }],
    [999, { ...member, pid: 999, ppid: 1, pgid: 999 }],
  ]);
  const escaped = work.escapedDescendants(holder, snapshot);
  expect(escaped).toEqual([
    {
      pgid: 125,
      members: [
        { ...member, pid: 125 },
        { ...member, pid: 126 },
      ],
    },
  ]);
  expect(
    work.escapedDescendants({ ...holder, startTime: 'reused' }, snapshot),
  ).toEqual([]);
  snapshot.delete(123);
  snapshot.delete(124);
  snapshot.get(125)!.ppid = 1;
  expect(work.escapedGroupsAlive(escaped, snapshot)).toBe(true);
  expect(work.escapedGroupsAlive(escaped, null)).toBeUndefined();
  snapshot.get(125)!.startTime = 'reused';
  snapshot.delete(126);
  expect(work.escapedGroupsAlive(escaped, snapshot)).toBeUndefined();
  snapshot.delete(125);
  expect(work.escapedGroupsAlive(escaped, snapshot)).toBe(false);
});
it('empty holder start time proves absence only with an absent pid and empty group', () => {
  const holder = { ...member, startTime: '', pgid: 123 };
  expect(work.groupState(holder, null)).toBe('unknown');
  expect(
    work.groupState(holder, new Map([[123, { ...member, pgid: 456 }]])),
  ).toBe('unknown');
  expect(
    work.groupState(
      holder,
      new Map([[124, { ...member, pid: 124, pgid: 123 }]]),
    ),
  ).toBe('unknown');
  expect(work.groupState(holder, new Map())).toBe('gone');
});

it('never kills an escaped group through a reused recorded member', () => {
  vi.mocked(execFileSync).mockReturnValue(
    output(123, 456, 'S', 'different incarnation'),
  );
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  expect(work.killEscapedGroups([{ pgid: 456, members: [member] }])).toBe(
    false,
  );
  expect(kill).not.toHaveBeenCalled();
});
it('merges escaped identities idempotently and refuses to discard history at the group cap', () => {
  const group = { pgid: 456, members: [member] };
  expect(work.mergeEscapedGroups([group], [group])).toEqual([group]);
  const recorded = Array.from({ length: 64 }, (_, i) => ({
    pgid: 1000 + i,
    members: [{ ...member, pid: 1000 + i }],
  }));
  expect(() => work.mergeEscapedGroups(recorded, [group])).toThrow(
    'Escaped group tracking limit exceeded',
  );
  expect(recorded).toHaveLength(64);
});
