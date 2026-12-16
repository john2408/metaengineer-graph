import { useEffect, useRef, useState } from 'react';
export const NARROW_SHEET = 392;
export function clampSheetWidth(width: number, windowWidth: number) {
  return Math.min(Math.max(360, width), Math.max(360, windowWidth * 0.7));
}
export const wideSheetWidth = (windowWidth: number) =>
  clampSheetWidth(Math.round(windowWidth * 0.55), windowWidth);
export function useSheetWidth() {
  const [width, setWidth] = useState(() => {
    let saved = NARROW_SHEET;
    try {
      saved = Number(localStorage.getItem('mg-sheet-width')) || saved;
    } catch {
      /* Storage is optional. */
    }
    return clampSheetWidth(saved, window.innerWidth);
  });
  const widened = useRef(false);
  const [dragging, setDragging] = useState(false);
  function resize(next: number) {
    setWidth(clampSheetWidth(next, window.innerWidth));
  }
  useEffect(() => {
    try {
      localStorage.setItem('mg-sheet-width', String(width));
    } catch {
      /* Storage is optional. */
    }
  }, [width]);
  useEffect(() => {
    const onResize = () =>
      setWidth((current) => clampSheetWidth(current, window.innerWidth));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return {
    width,
    dragging,
    setDragging,
    resize,
    toggle: () =>
      resize(
        width >= window.innerWidth * 0.5
          ? NARROW_SHEET
          : wideSheetWidth(window.innerWidth),
      ),
    widen: () => {
      if (!widened.current) {
        widened.current = true;
        setWidth((current) =>
          Math.max(current, wideSheetWidth(window.innerWidth)),
        );
      }
    },
  };
}
