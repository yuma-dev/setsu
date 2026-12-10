// lets deep children (feed cards, mentions, profile links) open/close the profile overlay without
// prop drilling
// provided by App.tsx, consumed via useAppNav()

import { createContext, useContext } from "react";

export interface AppNav {
  openProfile(userId: string): void;
  closeProfile(): void;
  /** Switch to the library route and clear any open profile overlay. */
  openLibrary(): void;
  /** Switch to settings, landing on a section (nav id, e.g. "audio") when given. */
  openSettings(section?: string): void;
  /** the library, filtered to one game like a rail game row click */
  openGame(gameId: string): void;
  openPlaytime(): void;
}

const noop = () => {};

export const AppNavContext = createContext<AppNav>({
  openProfile: noop,
  closeProfile: noop,
  openLibrary: noop,
  openSettings: noop,
  openGame: noop,
  openPlaytime: noop,
});

export function useAppNav(): AppNav {
  return useContext(AppNavContext);
}
