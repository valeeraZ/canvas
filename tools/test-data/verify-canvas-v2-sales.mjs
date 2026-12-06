import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseDataset, parsePublishedCanvas, parseQueryResult } from "../../packages/contracts/src/v2.ts";

function parse(text) {
  const input = JSON.parse(text);
  const dataset = parseDataset(input.dataset);
  const canvas = parsePublishedCanvas(input.canvas, [dataset]);
  const result = parseQueryResult(input.result);
  return { dataset, canvas, result };
}

const fixtureUrl = new URL("./canvas-v2-sales.json", import.meta.url);
const fixtureText = readFileSync(fixtureUrl, "utf8");
const expected = JSON.parse(fixtureText);
const mode = process.argv[2];

if (mode === "bench") {
  for (let i = 0; i < 1_000; i++) parse(fixtureText);

  const iterations = 10_000;
  let checkedRows = 0;
  let last;
  const start = performance.now();
  for (let i = 0; i < iterations; i++) {
    last = parse(fixtureText);
    checkedRows += last.result.rows.length;
  }
  const elapsedMs = performance.now() - start;
  assert.deepEqual(last, expected);
  assert.equal(checkedRows, iterations * expected.result.rowCount);
  process.stdout.write(JSON.stringify({
    bytes: Buffer.byteLength(fixtureText),
    iterations,
    checkedRows,
    microsecondsPerParse: elapsedMs * 1000 / iterations
  }) + "\n");
} else {
  assert.ok(mode === undefined || mode === "-", "Usage: verify-canvas-v2-sales.mjs [bench|-]");
  const parsed = parse(mode === "-" ? readFileSync(0, "utf8") : fixtureText);
  assert.deepEqual(parsed, expected);
  const query = parsed.canvas.widgets[0].querySpec;
  assert.deepEqual(parsed.result.columns.map(({ id }) => id), [
    ...query.dimensions.map(({ fieldId }) => fieldId),
    ...query.measures.map(({ id }) => id)
  ]);
  assert.equal(parsed.result.rows[0][1], "9007199254740993.07");
  process.stdout.write(JSON.stringify(parsed) + "\n");
}
