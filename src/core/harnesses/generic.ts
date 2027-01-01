import { basename } from 'node:path';
import { record, untestedSandbox } from './types.js';
import type { HarnessAdapter, HarnessRunInput } from './types.js';

// A guard against mistakes, not a security boundary: generic harnesses are
// configured by the product owner (trusted, see README "Security model"),
// are never sandboxed, and autonomous mode refuses them unless the product
// rules set allowUnsandboxed (plan decision 9). No list can prove that an
// arbitrary program treats an argument as data; this one catches the common
// shells and script interpreters.
const shells = new Set(
  'sh bash zsh dash ksh fish csh tcsh env xargs nohup timeout sudo cmd cmd.exe powershell pwsh node deno bun python python3 perl ruby php lua osascript awk gawk mawk nawk sed jq'.split(
    ' ',
  ),
);
const codeFlags = new Set(['-c', '/c', '-e', '--eval', '-Command', '-command']);
const placeholders = /\{\{([^{}]*)\}\}/g;
const allowed = new Set(['brief', 'cwd', 'model', 'readOnly']);
function argvTemplate(id: string, value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.some((v) => typeof v !== 'string') ||
    !value[0].trim()
  ) {
    throw new Error(
      `Harness ${id}: argv must be a non-empty array of strings with an executable`,
    );
  }
  for (const arg of value as string[]) {
    for (const match of arg.matchAll(placeholders)) {
      if (!allowed.has(match[1]))
        throw new Error(`Harness ${id}: unknown placeholder {{${match[1]}}}`);
    }
  }
  // The executable is fixed by the product: no placeholder may choose it.
  if (/\{\{/.test(value[0]))
    throw new Error(`Harness ${id}: the executable must not use a placeholder`);
  // The brief can carry untrusted item text: it must stay one literal argument.
  // It may not be part of a larger argument, follow a "run this code" flag,
  // or be handed to a shell or interpreter wrapper. (Flag parsing of a brief
  // that starts with "-" is the template's job, e.g. put "--" before it.)
  const strings = value as string[];
  const exe = basename(strings[0]).toLowerCase();
  strings.forEach((arg, i) => {
    if (!arg.includes('{{brief}}')) return;
    if (arg !== '{{brief}}')
      throw new Error(`Harness ${id}: {{brief}} must be a whole argument`);
    if (shells.has(exe))
      throw new Error(`Harness ${id}: {{brief}} may not be passed to ${exe}`);
    if (codeFlags.has(strings[i - 1]))
      throw new Error(
        `Harness ${id}: {{brief}} may not follow ${strings[i - 1]}`,
      );
  });
  return value as string[];
}
export function createGenericHarness(
  id: string,
  config: unknown,
): HarnessAdapter {
  const value = record(config);
  const argv = argvTemplate(id, value.argv);
  const reviewArgv =
    value.reviewArgv === undefined ? argv : argvTemplate(id, value.reviewArgv);
  return {
    id,
    // Conservative default (plan §7): worker roles only, never an
    // orchestrator; no orchestration record, so canOrchestrate is false.
    roles: ['implementer', 'reviewer'],
    sandbox: untestedSandbox('generic commands have no sandbox'),
    command(input: HarnessRunInput) {
      return (input.readOnly ? reviewArgv : argv).map((arg) =>
        arg.replace(placeholders, (_match, key: string) => {
          if (key === 'model' && input.model === undefined)
            throw new Error(`Harness ${id}: {{model}} requires a model`);
          return String(input[key as 'brief' | 'cwd' | 'model' | 'readOnly']);
        }),
      );
    },
    parse(log) {
      const summary = log
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .at(-1)
        ?.slice(0, 500);
      return summary ? { summary } : {};
    },
  };
}
