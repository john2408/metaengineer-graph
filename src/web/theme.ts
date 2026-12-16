import { useEffect, useState } from 'react';
import type { ITheme } from '@xterm/xterm';

export type ThemeMode = 'system' | 'light' | 'dark';
export type Theme = 'light' | 'dark';
export function parseThemeMode(value: string | null): ThemeMode {
  return value === 'light' || value === 'dark' ? value : 'system';
}
export function resolveTheme(mode: ThemeMode, systemDark: boolean): Theme {
  return mode === 'system' ? (systemDark ? 'dark' : 'light') : mode;
}
function savedMode() {
  try {
    return parseThemeMode(localStorage.getItem('mg-theme'));
  } catch {
    return 'system' as const;
  }
}
function apply(mode: ThemeMode) {
  const theme = resolveTheme(
    mode,
    matchMedia('(prefers-color-scheme: dark)').matches,
  );
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
  return theme;
}
// Set the theme before the first React render, including the entry screen.
apply(savedMode());
export function useTheme() {
  const [mode, setMode] = useState<ThemeMode>(savedMode);
  const [theme, setTheme] = useState<Theme>(() => apply(savedMode()));
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const update = () => setTheme(apply(mode));
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [mode]);
  function changeMode(next: ThemeMode) {
    try {
      localStorage.setItem('mg-theme', next);
    } catch {
      /* Theme still works when storage is unavailable. */
    }
    setMode(next);
    setTheme(apply(next));
  }
  return { mode, theme, changeMode };
}
function color(name: string) {
  return getComputedStyle(document.documentElement)
    .getPropertyValue(`--${name}`)
    .trim();
}
export function terminalPalette(): ITheme {
  return {
    background: color('terminal-bg'),
    foreground: color('terminal-text'),
    cursor: color('accent'),
    cursorAccent: color('terminal-bg'),
    selectionForeground: color('terminal-text'),
    selectionInactiveBackground: color('surface-raised'),
    selectionBackground: color('terminal-selection'),
    black: color('ansi-black'),
    red: color('ansi-red'),
    green: color('ansi-green'),
    yellow: color('ansi-yellow'),
    blue: color('ansi-blue'),
    magenta: color('ansi-magenta'),
    cyan: color('ansi-cyan'),
    white: color('ansi-white'),
    brightBlack: color('ansi-bright-black'),
    brightRed: color('ansi-bright-red'),
    brightGreen: color('ansi-bright-green'),
    brightYellow: color('ansi-bright-yellow'),
    brightBlue: color('ansi-bright-blue'),
    brightMagenta: color('ansi-bright-magenta'),
    brightCyan: color('ansi-bright-cyan'),
    brightWhite: color('ansi-bright-white'),
  };
}
