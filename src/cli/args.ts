export function parseArgs(args: string[]) {
  const words: string[] = [];
  const options = new Map<string, string | true>();
  // Options that may be given more than once, e.g. --repo a=… --repo b=….
  const lists = new Map<string, string[]>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '-h') {
      options.set('help', true);
      continue;
    }
    if (!arg.startsWith('--')) {
      words.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (['repo', 'add-repo'].includes(name)) {
      const value = args[++i];
      if (value === undefined || value.startsWith('--'))
        throw new Error(`Missing value for --${name}`);
      lists.set(name, [...(lists.get(name) ?? []), value]);
      options.set(name, value);
      continue;
    }
    if (options.has(name)) throw new Error(`Duplicate option --${name}`);
    if (
      [
        'json',
        'help',
        'ok',
        'fail',
        'list',
        'all',
        'swarm',
        'no-swarm',
        'detach',
        'prune',
      ].includes(name)
    )
      options.set(name, true);
    else {
      const value = args[++i];
      if (value === undefined || value.startsWith('--'))
        throw new Error(`Missing value for --${name}`);
      options.set(name, value);
    }
  }
  return {
    words,
    has: (name: string) => options.has(name),
    value: (name: string) => {
      if ((lists.get(name)?.length ?? 0) > 1)
        throw new Error(`Duplicate option --${name}`);
      const v = options.get(name);
      return typeof v === 'string' ? v : undefined;
    },
    values: (name: string) => lists.get(name) ?? [],
    check: (count: number, allowed: string[]) => {
      if (words.length !== count)
        throw new Error('Wrong number of arguments; run mg --help');
      for (const key of options.keys())
        if (!['json', 'product', ...allowed].includes(key))
          throw new Error(`Unknown option --${key}`);
    },
  };
}
