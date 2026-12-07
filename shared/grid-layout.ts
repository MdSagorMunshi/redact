/**
 * REDACT — shared/grid-layout.ts
 *
 * Pure isomorphic TypeScript. ZERO DOM, ZERO Node, ZERO Cloudflare APIs.
 *
 * Deterministic spiral parcel solver + axial boulevard coordinates. Maps a
 * sequential `monumentId` (1..N) onto an expanding counter-clockwise square
 * spiral of 22m parcels separated by 6m streets, with a widened 18m boulevard
 * cutting along every 6th row/column. The Central Cenotaph Plaza at the origin
 * is reserved and always left empty.
 */

/** Footprint of a single building parcel, in meters. */
export const PARCEL_SIZE = 22;

/** Local street width between parcels, in meters. */
export const STREET_WIDTH = 6;

/** Center-to-center parcel pitch (parcel + street), in meters. */
export const CELL_STRIDE = PARCEL_SIZE + STREET_WIDTH; // 28

/** Every 6th grid line becomes an axial boulevard. */
export const BOULEVARD_EVERY = 6;

/** Extra gap added along boulevards, in meters. */
export const BOULEVARD_EXTRA = 18;

/** Sector size used for chunked rendering + HUD sector labels. */
export const SECTOR_SIZE = 8;

/** Grid cells reserved for the REDACT Central Cenotaph Plaza. */
export const RESERVED_PLAZA_CELLS: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

const RESERVED_KEYS = new Set(RESERVED_PLAZA_CELLS.map(([x, z]) => `${x},${z}`));

/** True if the (gx, gz) cell is part of the reserved Central Cenotaph Plaza. */
export function isReservedPlazaCell(gx: number, gz: number): boolean {
  return RESERVED_KEYS.has(`${gx},${gz}`);
}

/** Canonical parcel key used for spatial hashmaps: `"gx,gz"`. */
export function parcelKey(gx: number, gz: number): string {
  return `${gx},${gz}`;
}

/** Sector label for the HUD, e.g. `[ +04, -02 ]`. */
export function formatSector(gx: number, gz: number): string {
  return `[ ${formatSigned(sectorX(gx))}, ${formatSigned(sectorZ(gz))} ]`;
}

/** Sector X index for a grid column. */
export function sectorX(gx: number): number {
  return Math.floor(gx / SECTOR_SIZE);
}

/** Sector Z index for a grid row. */
export function sectorZ(gz: number): number {
  return Math.floor(gz / SECTOR_SIZE);
}

export interface ParcelCoords {
  gx: number;
  gz: number;
  worldX: number;
  worldZ: number;
  sectorX: number;
  sectorZ: number;
}

/**
 * Map a parcel grid cell to exact world coordinates (meters), including the
 * widened axial boulevard offsets. Symmetric about the origin.
 */
export function parcelWorldPosition(gx: number, gz: number): { worldX: number; worldZ: number } {
  return {
    worldX: axisWorldCoordinate(gx),
    worldZ: axisWorldCoordinate(gz),
  };
}

/**
 * Map a sequential `monumentId` (1..N) onto its deterministic parcel.
 * The spiral is counter-clockwise, skips the reserved Central Plaza cells, and
 * is stable for all time: id 1 is always the first valid spiral cell, etc.
 */
export function getParcelCoords(monumentId: number): ParcelCoords {
  const s = spiralPositionForValidIndex(monumentId);
  const { gx, gz } = coordsForSpiralPosition(s);
  const { worldX, worldZ } = parcelWorldPosition(gx, gz);
  return {
    gx,
    gz,
    worldX,
    worldZ,
    sectorX: sectorX(gx),
    sectorZ: sectorZ(gz),
  };
}

/** Inverse: find the monument id (or 0 if reserved / not on the spiral) for a grid cell. */
export function monumentIdForCell(gx: number, gz: number): number {
  if (isReservedPlazaCell(gx, gz)) return 0;
  const s = spiralPositionForCoords(gx, gz);
  return validIndexForSpiralPosition(s);
}

// ---------------------------------------------------------------------------
// Internal spiral math
// ---------------------------------------------------------------------------

/**
 * Counter-clockwise square spiral position (1-based) -> grid coordinate.
 * Position 1 is (0, 0). Ring k begins at (k, -(k-1)).
 */
function coordsForSpiralPosition(s: number): { gx: number; gz: number } {
  if (s <= 1) return { gx: 0, gz: 0 };
  // Largest odd root <= sqrt(s): ring boundary.
  const root = Math.floor(Math.sqrt(s - 1));
  const k = (root + 1) >> 1; // ring index (>= 1)
  const base = (2 * k - 1) * (2 * k - 1); // position of the last cell of ring k-1
  const p = s - base; // 1..8k within the ring
  const twoK = 2 * k;

  if (p <= twoK) {
    // Right edge, ascending z.
    return { gx: k, gz: -(k - 1) + (p - 1) };
  }
  if (p <= 2 * twoK) {
    // Top edge, descending x.
    const t = p - twoK;
    return { gx: k - t, gz: k };
  }
  if (p <= 3 * twoK) {
    // Left edge, descending z.
    const t = p - 2 * twoK;
    return { gx: -k, gz: k - t };
  }
  // Bottom edge, ascending x.
  const t = p - 3 * twoK;
  return { gx: -k + t, gz: -k };
}

/** Inverse of `coordsForSpiralPosition`. */
function spiralPositionForCoords(gx: number, gz: number): number {
  const k = Math.max(Math.abs(gx), Math.abs(gz));
  if (k === 0) return 1;
  const base = (2 * k - 1) * (2 * k - 1);
  const twoK = 2 * k;

  if (gx === k && gz >= -(k - 1)) {
    // Right edge.
    return base + (gz + (k - 1)) + 1;
  }
  if (gz === k && gx <= k) {
    // Top edge (excluding already-counted top-right corner).
    return base + twoK + (k - gx);
  }
  if (gx === -k && gz <= k) {
    // Left edge.
    return base + 2 * twoK + (k - gz);
  }
  // Bottom edge.
  return base + 3 * twoK + (gx + k);
}

/** 1-based spiral position that yields the m-th valid (non-plaza) cell. */
function spiralPositionForValidIndex(m: number): number {
  let s = Math.max(1, m);
  // Only the origin + 4 axis neighbours are ever skipped, so this converges fast.
  while (validIndexForSpiralPosition(s) !== m) {
    if (validIndexForSpiralPosition(s) < m) s++;
    else s--;
    if (s < 1) s = 1;
  }
  return s;
}

/** How many valid (non-plaza) cells exist at or before spiral position `s`. */
function validIndexForSpiralPosition(s: number): number {
  const { gx, gz } = coordsForSpiralPosition(s);
  if (isReservedPlazaCell(gx, gz)) return 0; // reserved cells are never a valid index
  let reservedBefore = 0;
  for (const [rx, rz] of RESERVED_PLAZA_CELLS) {
    if (spiralPositionForCoords(rx, rz) <= s) reservedBefore++;
  }
  return s - reservedBefore;
}

/** World coordinate for one axis of a grid index, including boulevard widening. */
function axisWorldCoordinate(g: number): number {
  const lines = Math.floor(Math.abs(g) / BOULEVARD_EVERY);
  const boulevardShift = g < 0 ? -lines : lines;
  return g * CELL_STRIDE + boulevardShift * BOULEVARD_EXTRA;
}

function formatSigned(n: number): string {
  const sign = n >= 0 ? "+" : "-";
  return sign + String(Math.abs(n)).padStart(2, "0");
}
