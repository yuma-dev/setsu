import { GroupReset, SetGroup, SetRow } from "../rows";
import Toggle from "../../ui/Toggle";
import Select from "../../ui/Select";
import { useSettings } from "../SettingsContext";
import { useEffect, useState } from "react";
import { UI_FONTS, UI_FONT_DEFAULT, ensureWebfonts, fontStack } from "../fonts";
import { anyCachedGameIconPath } from "../../library/gameIcon";
import { NewTabLabel, NewTabLine } from "../../library/NewTab";

/** mini clip card used by both library previews */
function MockCard({
  isNew,
  iconSrc,
  grey,
}: {
  isNew?: boolean;
  iconSrc?: string;
  grey?: boolean;
}) {
  return (
    <div className={`mock-card${isNew ? " is-new" : ""}`} aria-hidden="true">
      <div className="mock-card-thumb">{isNew ? <NewTabLine /> : null}</div>
      {isNew ? <NewTabLabel /> : null}
      <div className="mock-card-foot">
        <div className="mock-card-text">
          <div className="mock-card-name">
            {isNew ? "Clutch ace" : "Ranked warmup"}
          </div>
          <div className="mock-card-meta">
            <span>{isNew ? "12m ago" : "2d ago"}</span>
            <span className="tag">{isNew ? "Highlight" : "Practice"}</span>
          </div>
        </div>
        {iconSrc ? (
          <span className="mock-card-game">
            <img
              src={iconSrc}
              alt=""
              draggable={false}
              style={{ filter: grey ? "grayscale(1) contrast(1.02)" : "none", opacity: grey ? 0.9 : 1 }}
            />
          </span>
        ) : null}
      </div>
    </div>
  );
}

export default function AppearanceSection() {
  const { settings, set } = useSettings();
  // picker previews every family in its own face; webfonts load on demand, so request them when
  // this section opens
  useEffect(() => {
    ensureWebfonts();
  }, []);
  const grey = Boolean(settings.iconGreyscale);
  const indicators = settings.showNewClipsIndicators !== false;
  // no icons resolved yet (fresh library): the preview row is skipped
  const [exampleIcon] = useState(() => {
    const iconPath = anyCachedGameIconPath();
    return iconPath ? `file://${iconPath}` : undefined;
  });

  return (
    <>
      <SetGroup
        title="App font"
        span2
        aside={<GroupReset onClick={() => void set("uiFont", UI_FONT_DEFAULT)} />}
      >
        <div className="font-flex">
          <div className="font-pick">
            <SetRow title="Interface font" description="Used across the whole app" stacked>
              <Select
                value={settings.uiFont || UI_FONT_DEFAULT}
                width={250}
                options={UI_FONTS.map((f) => ({
                  value: f.key,
                  label: f.label,
                  style: { fontFamily: f.stack },
                }))}
                onChange={(key) => void set("uiFont", key)}
                aria-label="Interface font"
              />
            </SetRow>
          </div>
          <div className="font-preview" style={{ fontFamily: fontStack(settings.uiFont) }}>
            <div className="font-preview-title">Yesterday · 12 clips</div>
            <div className="font-preview-body">
              The quick brown fox backflips over the lazy teammate. 0123456789
            </div>
            <div className="font-preview-chips">
              <span className="tag">Highlight</span>
              <span className="tag">Ranked</span>
              <span className="font-preview-time">2 hours ago</span>
            </div>
          </div>
        </div>
      </SetGroup>

      <SetGroup
        title="New clip indicators"
        aside={<Toggle checked={indicators} onChange={(v) => void set("showNewClipsIndicators", v)} aria-label="New clip indicators" />}
      >
        <p className="set-group-blurb">Highlight clips you haven't opened in the player yet.</p>
        <div className="mock-card-row">
          <MockCard isNew={indicators} />
          <MockCard />
        </div>
      </SetGroup>

      <SetGroup
        title="Greyscale game icons"
        aside={<Toggle checked={grey} onChange={(v) => void set("iconGreyscale", v)} aria-label="Greyscale game icons" />}
      >
        <p className="set-group-blurb">Mute the game icons on clip cards so thumbnails stand out.</p>
        {exampleIcon && (
          <div className="mock-card-row single">
            <MockCard iconSrc={exampleIcon} grey={grey} />
          </div>
        )}
      </SetGroup>
    </>
  );
}
