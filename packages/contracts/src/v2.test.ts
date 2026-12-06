import { describe, expect, it } from "vitest";
import fixture from "../../../tools/test-data/canvas-v2-sales.json";
import { v2 } from "./index";

function sales() {
  return structuredClone(fixture);
}

describe("Canvas v2 contracts", () => {
  it("round-trips the published canvas and result with exact decimal strings", () => {
    const fixture = sales();
    const dataset = v2.parseDataset(fixture.dataset);
    const canvas = v2.parsePublishedCanvas(fixture.canvas, [dataset]);
    const result = v2.parseQueryResult(fixture.result);
    const replay = JSON.parse(JSON.stringify({ dataset, canvas, result }));

    expect(replay).toEqual(fixture);
    expect(v2.parsePublishedCanvas(replay.canvas, [v2.parseDataset(replay.dataset)])).toEqual(canvas);
    expect(v2.parseQueryResult(replay.result)).toEqual(result);
    expect(result.rows[0][1]).toBe("9007199254740993.07");
  });

  it("resolves references by field ID after a display name change", () => {
    const fixture = sales();
    fixture.dataset.fields[0].name = "Sales territory";
    const dataset = v2.parseDataset(fixture.dataset);
    expect(v2.parsePublishedCanvas(fixture.canvas, [dataset])).toEqual(fixture.canvas);
  });

  it.each(["canvas", "dataset", "result"] satisfies (keyof typeof fixture)[])("rejects an unknown %s schema version", (kind) => {
    const fixture = sales();
    fixture[kind].schemaVersion = 2;
    const parse = {
      canvas: () => v2.parsePublishedCanvas(fixture.canvas, [v2.parseDataset(fixture.dataset)]),
      dataset: () => v2.parseDataset(fixture.dataset),
      result: () => v2.parseQueryResult(fixture.result)
    };
    expect(parse[kind]).toThrow(expect.objectContaining({
      code: "UNSUPPORTED_VERSION",
      path: `${kind}.schemaVersion`
    }));
  });

  it("rejects a stale dataset version and an unsupported nested schema", () => {
    const fixture = sales();
    const dataset = v2.parseDataset(fixture.dataset);
    const query = fixture.canvas.widgets[0].querySpec;
    query.semanticVersion = 2;
    expect(() => v2.parseQuerySpec(query, dataset)).toThrow(expect.objectContaining({
      code: "UNSUPPORTED_VERSION",
      path: "querySpec.semanticVersion"
    }));

    query.schemaVersion = 2;
    expect(() => v2.parsePublishedCanvas(fixture.canvas, [dataset])).toThrow(expect.objectContaining({
      code: "UNSUPPORTED_VERSION",
      path: "canvas.widgets[0].querySpec.schemaVersion"
    }));
  });

  const invalidReferences = [
    { path: "dimensions[0].fieldId", overrides: { dimensions: [{ fieldId: "missing_id" }] } },
    { path: "measures[0].fieldId", overrides: { measures: [{ id: "metric", fieldId: "missing_id", aggregation: "SUM" }] } },
    { path: "filters[0].fieldId", overrides: { filters: [{ fieldId: "missing_id", operator: "EQ", value: "North" }] } },
    { path: "orderBy[0].outputId", overrides: { orderBy: [{ outputId: "missing_id", direction: "ASC" }] } }
  ];

  it.each(invalidReferences)("reports the invalid reference at $path", ({ path, overrides }) => {
    const query = { ...fixture.canvas.widgets[0].querySpec, ...overrides };
    expect(() => v2.parseQuerySpec(query, v2.parseDataset(fixture.dataset))).toThrow(
      expect.objectContaining({ code: "INVALID_REFERENCE", path: `querySpec.${path}` })
    );
  });

  it("rejects duplicate query outputs and request properties outside the contract", () => {
    const fixture = sales();
    const query = fixture.canvas.widgets[0].querySpec;
    const dataset = v2.parseDataset(fixture.dataset);
    expect(() => v2.parseQuerySpec({ ...query, sql: "SELECT 1" }, dataset)).toThrow(
      expect.objectContaining({ code: "INVALID_VALUE", path: "querySpec.sql" })
    );
    query.measures[0].id = query.dimensions[0].fieldId;
    expect(() => v2.parseQuerySpec(query, dataset)).toThrow(
      expect.objectContaining({ code: "DUPLICATE_ID", path: "querySpec.outputs[1]" })
    );
  });

  it("validates aggregation and typed filters", () => {
    const fixture = sales();
    const query = fixture.canvas.widgets[0].querySpec;
    const dataset = v2.parseDataset(fixture.dataset);
    const filtered = {
      ...query,
      filters: [...query.filters, { fieldId: "field_region", operator: "IN", values: ["North", "South"] }]
    };
    expect(v2.parseQuerySpec(filtered, dataset)).toEqual(filtered);

    query.filters[0].value = "2026-02-30";
    expect(() => v2.parseQuerySpec(query, dataset)).toThrow(
      expect.objectContaining({ path: "querySpec.filters[0].value" })
    );

    query.filters[0].value = "2026-02-28";
    query.measures[0].fieldId = "field_region";
    expect(() => v2.parseQuerySpec(query, dataset)).toThrow(
      expect.objectContaining({ path: "querySpec.measures[0].aggregation" })
    );
  });

  it("rejects a widget extending past the grid", () => {
    const fixture = sales();
    fixture.canvas.widgets[0].layout.x = 5;
    expect(() => v2.parsePublishedCanvas(fixture.canvas, [v2.parseDataset(fixture.dataset)])).toThrow(
      expect.objectContaining({ code: "INVALID_VALUE", path: "canvas.widgets[0].layout" })
    );
  });

  it.each([250, "250.001", "250", "0250.00", "1e4", "1234567890123456789012345678901234567.00"])(
    "rejects a decimal with invalid encoding, precision or scale: %s", (value) => {
      const result = { ...fixture.result, rows: [["North", value], fixture.result.rows[1]] };
      expect(() => v2.parseQueryResult(result)).toThrow(
        expect.objectContaining({ code: "INVALID_VALUE", path: "result.rows[0][1]" })
      );
    }
  );

  it("checks row width and count and accepts a null cell", () => {
    const result = { ...fixture.result, rows: [["North", null], fixture.result.rows[1]] };
    expect(v2.parseQueryResult(result)).toEqual(result);
    expect(() => v2.parseQueryResult({ ...result, rowCount: 10 })).toThrow(
      expect.objectContaining({ path: "result.rowCount" })
    );
    expect(() => v2.parseQueryResult({ ...result, rows: [["North"], result.rows[1]] })).toThrow(
      expect.objectContaining({ path: "result.rows[0]" })
    );
  });

  it("accepts wide integers as strings and timestamps with sub-millisecond precision", () => {
    const columns = [
      { id: "wide_count", name: "Count", logicalType: "INTEGER" },
      { id: "event_time", name: "Event time", logicalType: "TIMESTAMP" }
    ];
    const rows = [["9007199254740993", "2026-10-01T23:59:59.123456789Z"], [0, null]];
    const result = { schemaVersion: 1, status: "SUCCEEDED", columns, rows, rowCount: 2, truncated: false };
    expect(v2.parseQueryResult(result)).toEqual(result);
    expect(() => v2.parseQueryResult({ ...result, rows: [[2 ** 53, null], rows[1]] })).toThrow(
      expect.objectContaining({ path: "result.rows[0][0]" })
    );
  });
});
