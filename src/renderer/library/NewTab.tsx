// the new-clip tab cut into the thumbnail's bottom-left corner. the cut itself is a mask on the
// thumbnail (styles.css, .clip-item.is-new), these are the two drawn parts. same geometry in both
// places: a 58x23 tab with a 9px corner, 10px ears where it meets the edges

// the outline's detour around the cut. stroked at twice the border width inside the masked box, the
// mask eats the half that falls in the cut. one path because separate pieces seamed when zoomed, and
// no run-on past its ends: the mask doesn't clip outside the box, a stub there drew a blob
const EDGE = "M0 0A10 10 0 0 0 10 10H49A9 9 0 0 1 58 19V23A10 10 0 0 0 68 33";
// the logo's four-point star, same as the recorder's save sparkles
const STAR = "M12 0C13.2 7.4 16.6 10.8 24 12 16.6 13.2 13.2 16.6 12 24 10.8 16.6 7.4 13.2 0 12 7.4 10.8 10.8 7.4 12 0Z";

export function NewTabLine() {
  return (
    <svg className="new-tab-line" width="68" height="33" viewBox="0 0 68 33" aria-hidden="true">
      <path d={EDGE} />
    </svg>
  );
}

/** goes outside the masked thumbnail (it sits in the cut), in a 16:9 box over it */
export function NewTabLabel() {
  return (
    <span className="new-tab-frame" aria-hidden="true">
      <span className="new-tab-label">
        <svg className="new-tab-star" viewBox="0 0 24 24">
          <path d={STAR} />
        </svg>
        New
      </span>
    </span>
  );
}
