// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// One pass through every animation in a millisecond: a greeting picture ends
// in its hero pose, which is the pose to show while it stands still.
const STILL =
  "<style>svg,svg *{animation-duration:1ms!important;animation-delay:0s!important;animation-iteration-count:1!important}</style>"

/** The picture without its movement; an <img> can't be paused from outside. */
export function stillSvg(svg: string): string {
  const end = svg.lastIndexOf("</svg>")
  return end < 0 ? svg : svg.slice(0, end) + STILL + svg.slice(end)
}

export function svgDataUrl(svg: string): string {
  return `data:image/svg+xml,${encodeURIComponent(svg)}`
}
