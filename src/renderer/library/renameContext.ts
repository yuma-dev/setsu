import { createContext, useContext } from "react";

// renaming persists via IPC and updates the shared clip list + open player
// context avoids threading the callback through every intermediate component
export type RenameFn = (originalName: string, newName: string) => Promise<boolean>;

export const RenameContext = createContext<RenameFn | null>(null);

export function useRename(): RenameFn | null {
  return useContext(RenameContext);
}

// the menu's "Rename" opens the card's own inline editor; the card is mounted, it was just right-clicked
const renameRequests = new Map<string, () => void>();

export function onRenameRequest(name: string, start: () => void): () => void {
  renameRequests.set(name, start);
  return () => {
    if (renameRequests.get(name) === start) renameRequests.delete(name);
  };
}

export function requestRename(name: string): boolean {
  const start = renameRequests.get(name);
  start?.();
  return Boolean(start);
}
