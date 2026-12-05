import type { ReactNode } from "react";

/** Menu content primitives, presentational. Drop inside a <Popover/> (anchored)
 * or a fixed wrapper (right-click context menu). */

export function MenuList({ children }: { children: ReactNode }) {
  return (
    <div className="menu" role="menu">
      {children}
    </div>
  );
}

interface MenuItemProps {
  children: ReactNode;
  icon?: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  onClick?: () => void;
  /** the key that does the same thing, shown on the right */
  hint?: string;
}

export function MenuItem({ children, icon, danger, disabled, onClick, hint }: MenuItemProps) {
  return (
    <button
      type="button"
      role="menuitem"
      className={`menu-item${danger ? " danger" : ""}${hint ? " has-hint" : ""}`}
      disabled={disabled}
      onClick={onClick}
    >
      <span className="menu-icon">{icon}</span>
      <span className="menu-label">{children}</span>
      {hint ? <kbd className="menu-kbd">{hint}</kbd> : null}
    </button>
  );
}

export function MenuDivider() {
  return <div className="menu-divider" role="separator" />;
}
