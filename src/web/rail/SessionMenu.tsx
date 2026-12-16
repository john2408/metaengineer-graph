import { useEffect, useLayoutEffect, useRef, useState } from 'react';
export type MenuItem = {
  label: string;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
  hint?: string;
};
/** A right-click menu at the pointer: arrows move, Escape or a click outside closes. */
export function SessionMenu({
  x,
  y,
  label,
  items,
  onClose,
  invoker,
}: {
  x: number;
  y: number;
  label: string;
  items: MenuItem[];
  onClose: () => void;
  /** Gets focus back when the keyboard closes the menu. */
  invoker?: HTMLElement | null;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: x, top: y });
  useLayoutEffect(() => {
    // Keep the menu inside the window.
    const box = menu.current?.getBoundingClientRect();
    if (!box) return;
    setPosition({
      left: Math.max(4, Math.min(x, window.innerWidth - box.width - 4)),
      top: Math.max(4, Math.min(y, window.innerHeight - box.height - 4)),
    });
    menu.current
      ?.querySelector<HTMLButtonElement>('[role=menuitem]:not(:disabled)')
      ?.focus();
  }, [x, y]);
  useEffect(() => {
    function outside(event: PointerEvent) {
      if (!menu.current?.contains(event.target as Node)) onClose();
    }
    document.addEventListener('pointerdown', outside, true);
    window.addEventListener('blur', onClose);
    window.addEventListener('resize', onClose);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('blur', onClose);
      window.removeEventListener('resize', onClose);
    };
  }, [onClose]);
  function keys(event: React.KeyboardEvent) {
    const buttons = [
      ...(menu.current?.querySelectorAll<HTMLButtonElement>(
        '[role=menuitem]:not(:disabled)',
      ) ?? []),
    ];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'Escape') {
      event.preventDefault();
      invoker?.focus();
      onClose();
    } else if (event.key === 'Tab') {
      // Back on the row, the browser's own Tab moves on from there.
      invoker?.focus();
      onClose();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      buttons[(index + step + buttons.length) % buttons.length]?.focus();
    }
  }
  return (
    <div
      ref={menu}
      className="context-menu"
      role="menu"
      aria-label={label}
      style={position}
      onKeyDown={keys}
      onContextMenu={(event) => event.preventDefault()}
    >
      {items.map((item) => (
        <button
          key={item.label}
          role="menuitem"
          className={item.danger ? 'danger-text' : undefined}
          disabled={item.disabled}
          title={item.hint}
          onClick={() => {
            onClose();
            item.onSelect();
          }}
        >
          {item.label}
          {item.disabled && item.hint && <small>{item.hint}</small>}
        </button>
      ))}
    </div>
  );
}
