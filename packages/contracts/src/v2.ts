export type ErrorCode =
  | "INVALID_VALUE"
  | "UNSUPPORTED_VERSION"
  | "INVALID_REFERENCE"
  | "DUPLICATE_ID";

export class ContractError extends Error {
  readonly code: ErrorCode;
  readonly path: string;

  constructor(code: ErrorCode, path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = "ContractError";
    this.code = code;
    this.path = path;
  }
}

function invalid(path: string, message: string): never {
  throw new ContractError("INVALID_VALUE", path, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function object<T extends object>(
  value: unknown,
  path: string,
  parse: (record: Record<string, unknown>) => T
): T {
  if (!isRecord(value)) invalid(path, "Expected an object");
  const result = parse(value);
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(result, key)) invalid(`${path}.${key}`, "Unknown property");
  }
  return result;
}

function list<T>(
  value: unknown,
  path: string,
  parse: (item: unknown, path: string) => T
): T[] {
  if (!Array.isArray(value)) invalid(path, "Expected an array");
  return Array.from(value, (item: unknown, index) => parse(item, `${path}[${index}]`));
}

function unique<T>(items: T[], path: string, key: (item: T) => string): T[] {
  const ids = new Set<string>();
  for (const [index, item] of items.entries()) {
    const id = key(item);
    if (ids.has(id)) throw new ContractError("DUPLICATE_ID", `${path}[${index}]`, id);
    ids.add(id);
  }
  return items;
}

function string(value: unknown, path: string): string {
  if (typeof value !== "string" || value.trim() === "") invalid(path, "Expected a non-empty string");
  return value;
}

function integer(value: unknown, path: string, min: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    invalid(path, `Expected a safe integer ≥ ${min}`);
  }
  return value;
}

function literal<const T extends string>(value: unknown, path: string, ...choices: T[]): T {
  const match = choices.find((choice) => choice === value);
  if (match === undefined) invalid(path, `Expected one of ${choices.join(", ")}`);
  return match;
}

function version(value: unknown, path: string): 1 {
  if (value !== 1) throw new ContractError("UNSUPPORTED_VERSION", path, "Expected schema version 1");
  return value;
}

function reference<T>(values: ReadonlyMap<string, T>, id: string, path: string): T {
  const value = values.get(id);
  if (value === undefined) throw new ContractError("INVALID_REFERENCE", path, id);
  return value;
}

function columns(value: unknown, path: string) {
  return unique(list(value, path, (item, at) => object(item, at, (column) => {
    const id = string(column.id, `${at}.id`);
    const name = string(column.name, `${at}.name`);
    const logicalType = literal(
      column.logicalType, `${at}.logicalType`, "STRING", "BOOLEAN", "INTEGER",
      "DECIMAL", "FLOAT", "DATE", "TIMESTAMP"
    );
    if (logicalType !== "DECIMAL") return { id, name, logicalType };
    const precision = integer(column.precision, `${at}.precision`, 1);
    const scale = integer(column.scale, `${at}.scale`, 0);
    if (scale > precision) invalid(`${at}.scale`, "Scale exceeds precision");
    const encoding = literal(column.encoding, `${at}.encoding`, "decimal-string");
    return { id, name, logicalType, precision, scale, encoding };
  })), path, (column) => column.id);
}

export type Column = ReturnType<typeof columns>[number];
export type Cell = string | number | boolean | null;

function isDate(value: string): boolean {
  const iso = `${value}T00:00:00.000Z`;
  const date = new Date(iso);
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(date.getTime()) && date.toISOString() === iso;
}

function isDecimal(value: string, precision: number, scale: number): boolean {
  const match = /^-?(0|[1-9]\d*)(?:\.(\d+))?$/.exec(value);
  if (!match || match[0] !== value) return false;
  const wholeDigits = match[1] === "0" ? 0 : match[1].length;
  return wholeDigits <= precision - scale && (match[2]?.length ?? 0) === scale;
}

function typedValue(value: unknown, column: Column, path: string): Exclude<Cell, null> {
  switch (column.logicalType) {
    case "STRING":
      if (typeof value === "string") return value;
      break;
    case "BOOLEAN":
      if (typeof value === "boolean") return value;
      break;
    case "INTEGER":
      if (typeof value === "number" && Number.isSafeInteger(value)) return value;
      if (typeof value === "string" && /^-?[1-9]\d*$/.test(value) && !Number.isSafeInteger(Number(value))) {
        return value;
      }
      break;
    case "DECIMAL":
      if (typeof value === "string" && isDecimal(value, column.precision, column.scale)) return value;
      break;
    case "FLOAT":
      if (typeof value === "number" && Number.isFinite(value)) return value;
      break;
    case "DATE":
      if (typeof value === "string" && isDate(value)) return value;
      break;
    case "TIMESTAMP":
      if (typeof value === "string" &&
          /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?Z$/.test(value) &&
          isDate(value.slice(0, 10))) return value;
      break;
  }
  return invalid(path, `Expected a valid ${column.logicalType} value`);
}

export function parseDataset(value: unknown) {
  const path = "dataset";
  return object(value, path, (dataset) => ({
    schemaVersion: version(dataset.schemaVersion, `${path}.schemaVersion`),
    id: string(dataset.id, `${path}.id`),
    semanticVersion: integer(dataset.semanticVersion, `${path}.semanticVersion`, 1),
    fields: columns(dataset.fields, `${path}.fields`)
  }));
}

export type Dataset = ReturnType<typeof parseDataset>;

export function parseQuerySpec(value: unknown, dataset: Dataset, path = "querySpec") {
  return object(value, path, (query) => {
    const schemaVersion = version(query.schemaVersion, `${path}.schemaVersion`);
    const datasetId = string(query.datasetId, `${path}.datasetId`);
    if (datasetId !== dataset.id) {
      throw new ContractError("INVALID_REFERENCE", `${path}.datasetId`, datasetId);
    }
    const semanticVersion = integer(query.semanticVersion, `${path}.semanticVersion`, 1);
    if (semanticVersion !== dataset.semanticVersion) {
      throw new ContractError("UNSUPPORTED_VERSION", `${path}.semanticVersion`, "Dataset version mismatch");
    }
    const fields = new Map(dataset.fields.map((field) => [field.id, field]));
    function resolveField(value: unknown, at: string) {
      return reference(fields, string(value, at), at);
    }

    const dimensions = list(query.dimensions, `${path}.dimensions`, (item, at) =>
      object(item, at, (dimension) => ({ fieldId: resolveField(dimension.fieldId, `${at}.fieldId`).id }))
    );
    const measures = list(query.measures, `${path}.measures`, (item, at) =>
      object(item, at, (measure) => {
        const id = string(measure.id, `${at}.id`);
        const field = resolveField(measure.fieldId, `${at}.fieldId`);
        const aggregation = literal(measure.aggregation, `${at}.aggregation`, "SUM", "COUNT", "MIN", "MAX", "AVG");
        if ((aggregation === "SUM" || aggregation === "AVG") &&
            field.logicalType !== "INTEGER" && field.logicalType !== "DECIMAL" && field.logicalType !== "FLOAT") {
          invalid(`${at}.aggregation`, `${aggregation} requires a numeric field`);
        }
        if ((aggregation === "MIN" || aggregation === "MAX") && field.logicalType === "BOOLEAN") {
          invalid(`${at}.aggregation`, `${aggregation} requires an ordered field`);
        }
        return { id, fieldId: field.id, aggregation };
      })
    );
    const outputIds = unique([
      ...dimensions.map((dimension) => dimension.fieldId),
      ...measures.map((measure) => measure.id)
    ], `${path}.outputs`, (id) => id);
    if (outputIds.length === 0) invalid(path, "Expected at least one dimension or measure");
    const outputs = new Map(outputIds.map((id) => [id, id]));

    const filters = list(query.filters, `${path}.filters`, (item, at) =>
      object(item, at, (filter) => {
        const field = resolveField(filter.fieldId, `${at}.fieldId`);
        const operator = literal(filter.operator, `${at}.operator`, "EQ", "NE", "LT", "LTE", "GT", "GTE", "IN");
        if (operator === "IN") {
          const values = list(filter.values, `${at}.values`, (entry, entryPath) => typedValue(entry, field, entryPath));
          if (values.length === 0) invalid(`${at}.values`, "Expected at least one filter value");
          return { fieldId: field.id, operator, values };
        }
        if (field.logicalType === "BOOLEAN" && operator !== "EQ" && operator !== "NE") {
          invalid(`${at}.operator`, "Expected an equality operator for BOOLEAN");
        }
        return { fieldId: field.id, operator, value: typedValue(filter.value, field, `${at}.value`) };
      })
    );
    const orderBy = unique(list(query.orderBy, `${path}.orderBy`, (item, at) =>
      object(item, at, (sort) => ({
        outputId: reference(outputs, string(sort.outputId, `${at}.outputId`), `${at}.outputId`),
        direction: literal(sort.direction, `${at}.direction`, "ASC", "DESC")
      }))
    ), `${path}.orderBy`, (sort) => sort.outputId);
    return { schemaVersion, datasetId, semanticVersion, dimensions, measures, filters, orderBy,
      limit: integer(query.limit, `${path}.limit`, 1) };
  });
}

export type QuerySpec = ReturnType<typeof parseQuerySpec>;

export function parsePublishedCanvas(value: unknown, datasets: readonly Dataset[]) {
  const path = "canvas";
  const catalog = new Map(datasets.map((dataset) => [dataset.id, dataset]));
  return object(value, path, (canvas) => {
    const schemaVersion = version(canvas.schemaVersion, `${path}.schemaVersion`);
    const id = string(canvas.id, `${path}.id`);
    const revisionId = string(canvas.revisionId, `${path}.revisionId`);
    const title = string(canvas.title, `${path}.title`);
    const layout = object(canvas.layout, `${path}.layout`, (grid) => ({
      columns: integer(grid.columns, `${path}.layout.columns`, 1),
      rowHeight: integer(grid.rowHeight, `${path}.layout.rowHeight`, 1)
    }));
    const widgets = unique(list(canvas.widgets, `${path}.widgets`, (item, at) =>
      object(item, at, (widget) => {
        const box = object(widget.layout, `${at}.layout`, (rect) => ({
          x: integer(rect.x, `${at}.layout.x`, 0),
          y: integer(rect.y, `${at}.layout.y`, 0),
          w: integer(rect.w, `${at}.layout.w`, 1),
          h: integer(rect.h, `${at}.layout.h`, 1)
        }));
        if (box.x > layout.columns - box.w) invalid(`${at}.layout`, "Widget exceeds grid width");

        const queryPath = `${at}.querySpec`;
        const rawQuery = widget.querySpec;
        if (!isRecord(rawQuery)) invalid(queryPath, "Expected an object");
        version(rawQuery.schemaVersion, `${queryPath}.schemaVersion`);
        const datasetId = string(rawQuery.datasetId, `${queryPath}.datasetId`);
        const dataset = reference(catalog, datasetId, `${queryPath}.datasetId`);
        return {
          id: string(widget.id, `${at}.id`),
          title: string(widget.title, `${at}.title`),
          layout: box,
          querySpec: parseQuerySpec(rawQuery, dataset, queryPath)
        };
      })
    ), `${path}.widgets`, (widget) => widget.id);
    return { schemaVersion, id, revisionId, title, layout, widgets };
  });
}

export type PublishedCanvas = ReturnType<typeof parsePublishedCanvas>;

export function parseQueryResult(value: unknown) {
  const path = "result";
  return object(value, path, (result) => {
    const schemaVersion = version(result.schemaVersion, `${path}.schemaVersion`);
    const status = literal(result.status, `${path}.status`, "SUCCEEDED");
    const resultColumns = columns(result.columns, `${path}.columns`);
    if (resultColumns.length === 0) invalid(`${path}.columns`, "Expected at least one column");
    const rows = list(result.rows, `${path}.rows`, (row, at) => {
      if (!Array.isArray(row) || row.length !== resultColumns.length) {
        invalid(at, "Expected one cell per column");
      }
      return resultColumns.map((column, index): Cell => {
        const value: unknown = row[index];
        return value === null ? null : typedValue(value, column, `${at}[${index}]`);
      });
    });
    const rowCount = integer(result.rowCount, `${path}.rowCount`, 0);
    if (rowCount !== rows.length) invalid(`${path}.rowCount`, "Expected the number of returned rows");
    const truncated = result.truncated;
    if (typeof truncated !== "boolean") invalid(`${path}.truncated`, "Expected a boolean");
    return { schemaVersion, status, columns: resultColumns, rows, rowCount, truncated };
  });
}

export type QueryResult = ReturnType<typeof parseQueryResult>;
