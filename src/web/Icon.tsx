export function Icon({
  name,
  size = 16,
}: {
  name:
    | 'back'
    | 'next'
    | 'plus'
    | 'minus'
    | 'close'
    | 'graph'
    | 'link'
    | 'folder'
    | 'file'
    | 'terminal'
    | 'check'
    | 'agent'
    | 'human'
    | 'layers'
    | 'rail'
    | 'activity'
    | 'fit'
    | 'sun'
    | 'moon'
    | 'monitor'
    | 'laptop'
    | 'worktree'
    | 'server';
  size?: number;
}) {
  const paths = {
    worktree:
      'M6 3v12m0-8h8a4 4 0 0 1 4 4v4M3 18a3 3 0 1 0 6 0 3 3 0 0 0-6 0Zm12 0a3 3 0 1 0 6 0 3 3 0 0 0-6 0Z',
    sun: 'M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5',
    moon: 'M20.5 13A8.5 8.5 0 0 1 11 3.5 8.5 8.5 0 1 0 20.5 13Z',
    monitor: 'M3 4h18v13H3V4Zm9 13v4m-4 0h8',
    laptop: 'M5 4h14v13H5V4Zm0 13-3 3h20l-3-3',
    server: 'M4 3h16v8H4V3Zm0 10h16v8H4v-8Zm3-6h.01M7 17h.01M11 7h6m-6 10h6',
    layers: 'm12 3 10 5-10 5L2 8l10-5Zm-10 9 10 5 10-5M2 16l10 5 10-5',
    rail: 'M3 4h18v16H3V4Zm5 0v16',
    activity: 'M3 12h4l3-7 4 14 3-7h4',
    fit: 'M9 3H3v6m12-6h6v6M3 15v6h6m12-6v6h-6',
    terminal: 'm5 7 5 5-5 5m8 0h6',
    check: 'm5 12 4 4L19 6',
    agent:
      'M5 4h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Z',
    human: 'M8 4h8l6 8-6 8H8l-6-8 6-8Z',
    back: 'M19 12H5m7-7-7 7 7 7',
    next: 'M5 12h14m-7-7 7 7-7 7',
    plus: 'M12 5v14M5 12h14',
    minus: 'M5 12h14',
    close: 'm6 6 12 12M6 18 18 6',
    graph:
      'm12 2 4 4-4 4-4-4 4-4Zm0 12 4 4-4 4-4-4 4-4ZM2 12l4-4 4 4-4 4-4-4Zm12 0 4-4 4 4-4 4-4-4Z',
    link: 'M7 17 17 7M7 7h10v10',
    file: 'M14 2H5v20h14V7l-5-5Zm0 0v6h5M8 12h8M8 16h8',
    folder: 'M3 7V5h6l2 2h10v13H3V7Z',
  };
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
