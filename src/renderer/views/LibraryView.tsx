import { memo } from "react";
import ClipGrid from "../library/ClipGrid";
import EmptyLibrary, { useForcedEmpty } from "../library/EmptyLibrary";
import type { UseClips } from "../library/useClips";
import type { LocalClip } from "../library/types";

interface LibraryViewProps {
  lib: UseClips;
  /** Clips after search + tag + collection filtering. */
  clips: LocalClip[];
  shuffled?: boolean;
  grayscaleIcons: boolean;
  /** Settings: show new-clip indicators (card glow + border). */
  showNewIndicators: boolean;
  /** Settings: hover preview volume (0-1). */
  previewVolume: number;
  /** Assignable global tags for the card "Manage tags" menu. */
  globalTags: string[];
  /** Create a new global tag, used by the "Manage tags" create action. */
  addGlobalTag: (tag: string) => void;
}

function LibraryView({
  lib,
  clips,
  shuffled = false,
  grayscaleIcons,
  showNewIndicators,
  previewVolume,
  globalTags,
  addGlobalTag,
}: LibraryViewProps) {
  const forcedEmpty = useForcedEmpty();
  return (
    <div className="library-view">
      {lib.loading ? (
        <div className="library-body">
          <div className="view-placeholder">
            <div className="placeholder-mark dia" aria-hidden="true">
              ◇
            </div>
            <p>Loading clips…</p>
          </div>
        </div>
      ) : lib.clips.length === 0 || forcedEmpty ? (
        <EmptyLibrary clipLocation={lib.clipLocation} />
      ) : (
        <ClipGrid
          clips={clips}
          shuffled={shuffled}
          thumbnails={lib.thumbnails}
          grayscaleIcons={grayscaleIcons}
          showNewIndicators={showNewIndicators}
          previewVolume={previewVolume}
          clipLocation={lib.clipLocation}
          removeClips={lib.removeClips}
          restoreClips={lib.restoreClips}
          renameClip={lib.renameClip}
          markClipsWatched={lib.markClipsWatched}
          markClipsNew={lib.markClipsNew}
          setClipTags={lib.setClipTags}
          setFavorite={lib.setFavorite}
          globalTags={globalTags}
          addGlobalTag={addGlobalTag}
        />
      )}

      {lib.generatingCount > 0 ? (
        <div className="thumb-gen-indicator">Generating {lib.generatingCount} thumbnails…</div>
      ) : null}
    </div>
  );
}

// memoized: app-shell state changes (rail width, route, etc) shouldn't
// reconcile the 2,000-card grid underneath
export default memo(LibraryView);
