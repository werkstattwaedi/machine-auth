// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// The workshop colours of the Farbkonzept, one pennant each per arc.
const COLORS = [
  "var(--color-ws-holz)",
  "var(--color-ws-metall)",
  "var(--color-ws-keramik)",
  "var(--color-ws-textil)",
  "var(--color-ws-schmuck)",
  "var(--color-ws-glas)",
  "var(--color-ws-stein)",
  "var(--color-ws-malen)",
  "var(--color-ws-makerspace)",
]
const ARCS = 2
const ARC_WIDTH = 640
/** Four times the depth an arc hangs through. */
const SAG = 120
const TOP = 4

const PENNANTS = Array.from({ length: ARCS * COLORS.length }, (_, index) => {
  const arc = Math.floor(index / COLORS.length)
  const i = index % COLORS.length
  // Position along the arc, 0…1; the pennant hangs square to the string.
  const u = (i + 0.5) / COLORS.length
  const angle = (Math.atan((SAG * (1 - 2 * u)) / ARC_WIDTH) * 180) / Math.PI
  const x = (arc + u) * ARC_WIDTH
  const y = TOP + SAG * u * (1 - u)
  return {
    transform: `translate(${x.toFixed(1)} ${y.toFixed(1)}) rotate(${angle.toFixed(1)})`,
    // Shifted per arc, so the two halves don't mirror each other.
    color: COLORS[(i + arc * 4) % COLORS.length],
  }
})

/** The pennant chain of the layout «Wimpel», hanging across the whole wall. */
export function Pennants() {
  return (
    <div className="gst-pennants" aria-hidden="true" data-testid="greeting-pennants">
      <svg viewBox="0 0 1280 84">
        {PENNANTS.map((pennant) => (
          <path
            key={pennant.transform}
            transform={pennant.transform}
            d="M-19 0H19L0 42Z"
            style={{ fill: pennant.color }}
          />
        ))}
        <path
          d="M0 4Q320 64 640 4Q960 64 1280 4"
          fill="none"
          stroke="#82979c"
          strokeWidth="3"
        />
      </svg>
    </div>
  )
}
