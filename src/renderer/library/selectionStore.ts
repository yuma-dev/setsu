import { create } from "zustand";

// the grid's selection mirrored for whoever shows it (the selection bar). the grid itself still
// keeps the set in a ref and toggles .selected classes, so picking a card never re-renders 2000 cards
interface SelectionStore {
  /** display order, as the grid selected them */
  names: string[];
  /** the bar's actions go back through the grid, which owns the set */
  clear: () => void;
}

export const useSelectionStore = create<SelectionStore>(() => ({
  names: [],
  clear: () => undefined,
}));

export function publishSelection(names: Iterable<string>): void {
  useSelectionStore.setState({ names: [...names] });
}
