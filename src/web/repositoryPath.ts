export function newRepositoryPath(parent: string, shortName: string) {
  if (!shortName) return parent;
  const separator = parent.includes('\\') ? '\\' : '/';
  return `${parent.replace(/[/\\]+$/, '')}${separator}${shortName}`;
}
