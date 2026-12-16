export function wrapLabel(label: string): string[] {
  const lines: string[] = [];
  for (const paragraph of label.replace(/<br\s*\/?\s*>/gi, '\n').split('\n')) {
    let line = '';
    for (const word of paragraph.trim().split(/\s+/)) {
      if (!word) continue;
      if (line && line.length + word.length + 1 > 26) {
        lines.push(line);
        line = '';
      }
      let rest = word;
      while (rest.length > 26) {
        lines.push(rest.slice(0, 26));
        rest = rest.slice(26);
      }
      line = line ? `${line} ${rest}` : rest;
    }
    if (line) lines.push(line);
  }
  return lines.length > 3
    ? [...lines.slice(0, 2), `${lines[2].slice(0, 25)}…`]
    : lines;
}
