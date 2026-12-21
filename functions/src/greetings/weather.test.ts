// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { expect } from "chai";
import { readFileSync } from "fs";
import { join } from "path";
import { DEFAULT_GREETING_SETTINGS, weatherKinds } from "@oww/shared";
import { parseStationCsv } from "./weather";

/** The station's file as published on 21 December 2026, 22:49 UTC. */
const RECORDED = readFileSync(
  // From lib/src/greetings, where the compiled test runs.
  join(__dirname, "../../../test/fixtures/ogd-smn_wae_t_now.csv"),
  "utf8"
);

const HEADER = "station_abbr;reference_timestamp;tre200s0;rre150z0";

/** One row per entry: [UTC time, temperature, precipitation]. */
function csv(...rows: [string, string, string][]): string {
  return [HEADER, ...rows.map(([at, t, r]) => `WAE;${at};${t};${r}`)].join("\r\n") + "\r\n";
}

const utc = (iso: string) => Date.parse(iso);

describe("parseStationCsv", () => {
  it("reads a recorded file", () => {
    const rows = RECORDED.trim().split(/\r?\n/).slice(1).map((line) => line.split(";"));
    const measurement = parseStationCsv(RECORDED)!;
    expect(measurement.measuredAt).to.equal(utc("2026-12-21T22:40:00Z"));
    expect(measurement.temperatureC).to.equal(2.9);
    expect(measurement.rain60Mm).to.equal(0);
    // 03:00 in winter is 02:00 UTC, twelve rows into the file.
    const today = rows.slice(12).map((cells) => Number(cells[2]));
    expect(measurement.maxTodayC).to.equal(Math.max(...today));
    expect(
      weatherKinds(
        measurement,
        DEFAULT_GREETING_SETTINGS.weather,
        new Date("2026-12-21T22:50:00Z")
      )
    ).to.deep.equal([]);
  });

  it("adds up the last six rows of precipitation", () => {
    const measurement = parseStationCsv(
      csv(
        ["06.07.2026 13:00", "20", "9"],
        ["06.07.2026 13:10", "20", "0.1"],
        ["06.07.2026 13:20", "20", "0.1"],
        ["06.07.2026 13:30", "20", ""],
        ["06.07.2026 13:40", "20", "0.1"],
        ["06.07.2026 13:50", "20", "0"],
        ["06.07.2026 14:00", "20", "0.7"]
      )
    );
    expect(measurement?.rain60Mm).to.equal(1);
  });

  it("starts the day's maximum at 03:00 Zurich, in summer 01:00 UTC", () => {
    const measurement = parseStationCsv(
      csv(
        ["06.07.2026 00:50", "31", "0"],
        ["06.07.2026 01:00", "24", "0"],
        ["06.07.2026 01:10", "23.5", "0"]
      )
    );
    expect(measurement?.maxTodayC).to.equal(24);
  });

  it("never reads a missing value as zero", () => {
    expect(
      parseStationCsv(csv(["06.07.2026 13:50", "", "0.3"], ["06.07.2026 14:00", "", ""]))
    ).to.deep.equal({
      measuredAt: utc("2026-07-06T13:50:00Z"),
      temperatureC: null,
      maxTodayC: null,
      rain60Mm: 0.3,
    });
    expect(parseStationCsv(csv(["06.07.2026 14:00", "18", "-"]))?.rain60Mm).to.equal(null);
  });

  it("returns null for anything that isn't a station file with values", () => {
    for (const file of [
      "",
      HEADER,
      csv(["06.07.2026 14:00", "", ""]),
      csv(["2026-07-06T14:00Z", "18", "0"]),
      "<html><body>Service unavailable</body></html>",
      "station_abbr;reference_timestamp;temp\nWAE;06.07.2026 14:00;18",
    ]) {
      expect(parseStationCsv(file), file).to.equal(null);
    }
  });
});
