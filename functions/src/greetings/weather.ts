// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * The weather outside, for the greetings (#872): measurements of the
 * MeteoSwiss station in Wädenswil, published every 10 minutes as open data
 * (CC BY, «Quelle: MeteoSchweiz»). Cached in `config/greetingWeather` for all
 * instances; `weatherKinds` applies the thresholds at the tap.
 */

import { getFirestore } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import {
  WEATHER_MAX_AGE_MS,
  isSameBusinessDay,
  type WeatherMeasurement,
} from "@oww/shared";
import { waitAtMost } from "./patience";

/** All of the current UTC day, one row per 10 minutes. */
const STATION_URL =
  "https://data.geo.admin.ch/ch.meteoschweiz.ogd-smn/wae/ogd-smn_wae_t_now.csv";

const REFRESH_AFTER_MS = 10 * 60 * 1000;
/** After a failure: don't make every tap wait for a station that is down. */
const RETRY_AFTER_MS = 2 * 60 * 1000;
const FETCH_TIMEOUT_MS = 3000;
/**
 * How long a tap waits for a refresh. CPU is throttled once the response is
 * out, so a refresh left entirely to the background might never finish;
 * giving it a moment while the tap does its own work usually suffices. With
 * a usable older measurement at hand there is less to gain from waiting.
 */
const WAIT_WITH_MEASUREMENT_MS = 300;
const WAIT_WITHOUT_MEASUREMENT_MS = 800;

/** `config/greetingWeather`. Times are epoch ms. */
export type StoredWeather = Omit<WeatherMeasurement, "measuredAt"> & {
  measuredAt: number | null;
  /** Last successful fetch. */
  fetchedAt: number | null;
  /** Last fetch, failed ones included. */
  attemptedAt: number;
};

const weatherDoc = () => getFirestore().doc("config/greetingWeather");

function parseNumber(cell: string | undefined): number | null {
  // Number("") is 0, which would turn a missing measurement into frost.
  if (cell === undefined || cell.trim() === "") return null;
  const value = Number(cell);
  return Number.isFinite(value) ? value : null;
}

/** "21.12.2026 22:40", always UTC, whatever the season. */
function parseTimestamp(cell: string | undefined): number | null {
  const match = /^(\d{2})\.(\d{2})\.(\d{4}) (\d{2}):(\d{2})$/.exec(cell?.trim() ?? "");
  if (!match) return null;
  const [day, month, year, hour, minute] = match.slice(1).map(Number);
  return Date.UTC(year, month - 1, day, hour, minute);
}

/**
 * The latest state in a station file, or null when it holds no measurement.
 *
 * "Today" is the business day (03:00 Zurich). It starts at 01:00 or 02:00
 * UTC, so the file, which starts anew at 00:00 UTC, always has all of it.
 */
export function parseStationCsv(csv: string): WeatherMeasurement | null {
  const [header, ...lines] = csv.replace(/^\uFEFF/, "").split(/\r?\n/);
  const columns = header.split(";").map((name) => name.trim());
  const time = columns.indexOf("reference_timestamp");
  const temperature = columns.indexOf("tre200s0");
  const precipitation = columns.indexOf("rre150z0");
  if (time < 0 || temperature < 0 || precipitation < 0) return null;

  const rows = lines
    .map((line) => {
      const cells = line.split(";");
      return {
        at: parseTimestamp(cells[time]),
        temperatureC: parseNumber(cells[temperature]),
        rainMm: parseNumber(cells[precipitation]),
      };
    })
    // The newest row can be there before its values are.
    .filter(
      (row): row is typeof row & { at: number } =>
        row.at !== null && (row.temperatureC !== null || row.rainMm !== null)
    )
    .sort((a, b) => a.at - b.at);
  if (rows.length === 0) return null;

  const measuredAt = rows[rows.length - 1].at;
  // A row's precipitation is the sum of the 10 minutes before its time.
  const lastHour = rows.filter((row) => row.at > measuredAt - 60 * 60 * 1000);
  const today = rows.filter((row) => isSameBusinessDay(new Date(row.at), new Date(measuredAt)));
  const temperatures = (of: typeof rows) =>
    of.flatMap((row) => (row.temperatureC === null ? [] : [row.temperatureC]));
  const rain = lastHour.flatMap((row) => (row.rainMm === null ? [] : [row.rainMm]));

  return {
    measuredAt,
    temperatureC: temperatures(lastHour).pop() ?? null,
    maxTodayC: temperatures(today).reduce<number | null>(
      (max, value) => (max === null ? value : Math.max(max, value)),
      null
    ),
    // Rounded: 0.7 + 0.1 must reach a threshold of 0.8.
    rain60Mm:
      rain.length === 0 ? null : Math.round(rain.reduce((a, b) => a + b, 0) * 10) / 10,
  };
}

type FetchCsv = () => Promise<string>;

const fetchFromStation: FetchCsv = async () => {
  const response = await fetch(STATION_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
};

let fetchCsv: FetchCsv | null = null;

/** Tests: replace the station (`null` restores the default). */
export function setGreetingWeatherSourceForTest(source: FetchCsv | null): void {
  fetchCsv = source;
  refreshing = null;
}

/**
 * In the emulator there is no station unless a test provides one: dev and
 * e2e runs must not depend on the network or on the weather. They seed the
 * doc instead.
 */
function currentSource(): FetchCsv | null {
  if (fetchCsv) return fetchCsv;
  const emulated =
    process.env.FUNCTIONS_EMULATOR === "true" || !!process.env.FIRESTORE_EMULATOR_HOST;
  return emulated ? null : fetchFromStation;
}

function usableMeasurement(
  stored: StoredWeather | undefined,
  now: number
): WeatherMeasurement | null {
  if (!stored || typeof stored.measuredAt !== "number") return null;
  if (now - stored.measuredAt > WEATHER_MAX_AGE_MS) return null;
  const { measuredAt, temperatureC, maxTodayC, rain60Mm } = stored;
  return { measuredAt, temperatureC, maxTodayC, rain60Mm };
}

function needsRefresh(stored: StoredWeather | undefined, now: number): boolean {
  if (!stored) return true;
  const failed = stored.fetchedAt !== stored.attemptedAt;
  return now - stored.attemptedAt >= (failed ? RETRY_AFTER_MS : REFRESH_AFTER_MS);
}

const NOTHING_YET: Omit<StoredWeather, "attemptedAt"> = {
  measuredAt: null,
  temperatureC: null,
  maxTodayC: null,
  rain60Mm: null,
  fetchedAt: null,
};

/**
 * Note the attempt before making it; false when another instance has just
 * done so. Once the tap is answered the CPU is throttled, so with a station
 * that hangs nothing after the fetch is sure to run: without the note, every
 * tap on every instance would wait for it again.
 */
async function claimAttempt(now: number): Promise<boolean> {
  return getFirestore().runTransaction(async (tx) => {
    const stored = (await tx.get(weatherDoc())).data() as StoredWeather | undefined;
    if (!needsRefresh(stored, now)) return false;
    tx.set(weatherDoc(), {
      ...NOTHING_YET,
      ...stored,
      attemptedAt: now,
    } satisfies StoredWeather);
    return true;
  });
}

async function store(measurement: WeatherMeasurement, now: number): Promise<void> {
  await getFirestore().runTransaction(async (tx) => {
    const stored = (await tx.get(weatherDoc())).data() as StoredWeather | undefined;
    // An instance frozen after its answer may get here long after another
    // one has tried again.
    if (!stored || stored.attemptedAt !== now) return;
    const newer = stored.measuredAt === null || measurement.measuredAt >= stored.measuredAt;
    tx.update(weatherDoc(), { ...(newer ? measurement : {}), fetchedAt: now });
  });
}

/** Fetch and store; never rejects. */
async function refresh(source: FetchCsv, now: number): Promise<WeatherMeasurement | null> {
  let measurement: WeatherMeasurement | null = null;
  try {
    if (!(await claimAttempt(now))) return null;
    measurement = parseStationCsv(await source());
    if (measurement) await store(measurement, now);
    else logger.warn("greeting weather: no measurement in the station file");
  } catch (error) {
    logger.warn("greeting weather: refresh failed", { error: String(error) });
  }
  return measurement;
}

let refreshing: Promise<WeatherMeasurement | null> | null = null;

/**
 * The latest measurement, or null without a usable one. Never rejects and
 * waits only briefly for the station: a late answer is stored for the next
 * tap.
 */
export async function loadGreetingWeather(
  now: Date = new Date()
): Promise<WeatherMeasurement | null> {
  try {
    const nowMs = now.getTime();
    const stored = (await weatherDoc().get()).data() as StoredWeather | undefined;
    const usable = usableMeasurement(stored, nowMs);
    const source = currentSource();
    if (!source || !needsRefresh(stored, nowMs)) return usable;

    refreshing ??= refresh(source, nowMs).finally(() => {
      refreshing = null;
    });
    const fresh = await waitAtMost(
      refreshing,
      usable ? WAIT_WITH_MEASUREMENT_MS : WAIT_WITHOUT_MEASUREMENT_MS
    );
    if (!fresh || !usable) return fresh ?? usable;
    // The station's file comes from a cache and can be behind what we have.
    return fresh.measuredAt >= usable.measuredAt ? fresh : usable;
  } catch (error) {
    logger.warn("greeting weather: unavailable", { error: String(error) });
    return null;
  }
}
