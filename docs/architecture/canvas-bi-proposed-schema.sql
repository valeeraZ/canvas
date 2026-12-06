-- Canvas BI 元数据 Schema 提案；仅供评审，尚未实施，不应直接执行。
-- 这是 PostgreSQL 表定义，不是 Hive / Trino DDL。
-- JSON 字段必须由应用使用白名单 Schema 验证；数据库 CHECK 不能证明没有业务数据。
-- 主键使用示意性应用 ID（例如 ds_orders）；实际可统一使用 ULID / UUID。

CREATE TABLE data_source (
  id text PRIMARY KEY,
  tenant_id text NOT NULL,
  app_id text NOT NULL,
  name text NOT NULL,
  source_type text NOT NULL CHECK (source_type IN ('TRINO_HIVE', 'S3_FILE')),
  connection_ref text NOT NULL,
  -- 如企业 Trino 连接引用、默认 Catalog、S3 配置引用；不可保存源行或明文凭证。
  config_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(config_json) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, app_id, id)
);

CREATE TABLE dataset (
  id text PRIMARY KEY,
  tenant_id text NOT NULL,
  app_id text NOT NULL,
  data_source_id text NOT NULL,
  name text NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('HIVE_TABLE', 'UPLOADED_FILE')),
  trino_catalog text,
  trino_schema text,
  trino_table text,
  active_file_version text,
  semantic_version bigint NOT NULL DEFAULT 1 CHECK (semantic_version > 0),
  -- Hive 无可靠快照标识时用于显式缓存失效；它不是业务数据快照 ID。
  cache_generation bigint NOT NULL DEFAULT 1 CHECK (cache_generation > 0),
  metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata_json) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, app_id, id),
  FOREIGN KEY (tenant_id, app_id, data_source_id)
    REFERENCES data_source (tenant_id, app_id, id),
  CHECK (
    (source_kind = 'HIVE_TABLE'
      AND trino_catalog IS NOT NULL AND trino_schema IS NOT NULL AND trino_table IS NOT NULL
      AND active_file_version IS NULL)
    OR
    (source_kind = 'UPLOADED_FILE'
      AND trino_catalog IS NULL AND trino_schema IS NULL AND trino_table IS NULL)
  )
);

CREATE TABLE dataset_file_version (
  tenant_id text NOT NULL,
  app_id text NOT NULL,
  dataset_id text NOT NULL,
  file_version text NOT NULL,
  bucket text NOT NULL,
  object_key text NOT NULL,
  object_version_id text,
  -- ETag 仅为对象元数据，不能普遍解释为内容 hash。
  object_etag text,
  file_format text NOT NULL CHECK (file_format IN ('CSV', 'XLSX')),
  original_file_name text NOT NULL,
  file_size_bytes bigint NOT NULL CHECK (file_size_bytes >= 0),
  -- sheetName, headerRow, delimiter, encoding, dateFormat 等；禁止单元格 / 行内容。
  parse_options_json jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(parse_options_json) = 'object'),
  inspection_status text NOT NULL DEFAULT 'UNINSPECTED'
    CHECK (inspection_status IN ('UNINSPECTED', 'INSPECTING', 'READY', 'FAILED')),
  event_publish_status text NOT NULL DEFAULT 'PENDING'
    CHECK (event_publish_status IN ('PENDING', 'PUBLISHED')),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, app_id, dataset_id, file_version),
  -- 一个不可变对象可供多个解析配置版本引用；重新上传必须生成新的对象 key。
  FOREIGN KEY (tenant_id, app_id, dataset_id)
    REFERENCES dataset (tenant_id, app_id, id)
);

ALTER TABLE dataset
  ADD CONSTRAINT dataset_active_file_version_fk
  FOREIGN KEY (tenant_id, app_id, id, active_file_version)
    REFERENCES dataset_file_version (tenant_id, app_id, dataset_id, file_version);

CREATE TABLE dataset_field (
  tenant_id text NOT NULL,
  app_id text NOT NULL,
  dataset_id text NOT NULL,
  semantic_version bigint NOT NULL CHECK (semantic_version > 0),
  field_id text NOT NULL,
  display_name text NOT NULL,
  logical_type text NOT NULL
    CHECK (logical_type IN ('STRING', 'BOOLEAN', 'INTEGER', 'DECIMAL', 'FLOAT', 'DATE', 'TIMESTAMP')),
  decimal_precision integer,
  decimal_scale integer,
  field_role text NOT NULL CHECK (field_role IN ('DIMENSION', 'MEASURE', 'BOTH')),
  -- Hive 已有物理列名，或 CSV / XLSX 的列标题及索引；不存列值。
  source_column_name text NOT NULL,
  source_column_index integer CHECK (source_column_index >= 0),
  nullable boolean NOT NULL DEFAULT true,
  allowed_aggregations text[] NOT NULL DEFAULT '{}',
  metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata_json) = 'object'),
  PRIMARY KEY (tenant_id, app_id, dataset_id, semantic_version, field_id),
  FOREIGN KEY (tenant_id, app_id, dataset_id)
    REFERENCES dataset (tenant_id, app_id, id),
  CHECK (
    (logical_type = 'DECIMAL' AND decimal_precision IS NOT NULL AND decimal_scale IS NOT NULL
      AND decimal_precision BETWEEN 1 AND 38
      AND decimal_scale BETWEEN 0 AND decimal_precision)
    OR (logical_type <> 'DECIMAL' AND decimal_precision IS NULL AND decimal_scale IS NULL)
  )
);

CREATE TABLE dashboard (
  id text PRIMARY KEY,
  tenant_id text NOT NULL,
  app_id text NOT NULL,
  name text NOT NULL,
  draft_revision_id text,
  published_revision_id text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, app_id, id)
);

CREATE TABLE dashboard_revision (
  id text PRIMARY KEY,
  tenant_id text NOT NULL,
  app_id text NOT NULL,
  dashboard_id text NOT NULL,
  revision_number integer NOT NULL CHECK (revision_number > 0),
  -- 仅布局 / VizSpec / QuerySpec / Dataset 绑定；不得嵌入 chart 的 data / rows。
  definition_json jsonb NOT NULL CHECK (jsonb_typeof(definition_json) = 'object'),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  UNIQUE (tenant_id, app_id, dashboard_id, id),
  UNIQUE (tenant_id, app_id, dashboard_id, revision_number),
  FOREIGN KEY (tenant_id, app_id, dashboard_id)
    REFERENCES dashboard (tenant_id, app_id, id)
);

ALTER TABLE dashboard
  ADD CONSTRAINT dashboard_draft_revision_fk
  FOREIGN KEY (tenant_id, app_id, id, draft_revision_id)
    REFERENCES dashboard_revision (tenant_id, app_id, dashboard_id, id);

ALTER TABLE dashboard
  ADD CONSTRAINT dashboard_published_revision_fk
  FOREIGN KEY (tenant_id, app_id, id, published_revision_id)
    REFERENCES dashboard_revision (tenant_id, app_id, dashboard_id, id);

CREATE TABLE query_job (
  id text PRIMARY KEY,
  tenant_id text NOT NULL,
  app_id text NOT NULL,
  dataset_id text NOT NULL,
  requested_by text NOT NULL,
  job_kind text NOT NULL CHECK (job_kind IN ('QUERY_HIVE', 'QUERY_FILE', 'INSPECT_FILE')),
  status text NOT NULL DEFAULT 'QUEUED'
    CHECK (status IN ('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT')),
  semantic_version bigint NOT NULL CHECK (semantic_version > 0),
  resolved_file_version text,
  -- 保存查询配置允许；禁止放原始行、完整 SQL 响应或结果 body。
  query_spec_json jsonb CHECK (query_spec_json IS NULL OR jsonb_typeof(query_spec_json) = 'object'),
  security_fingerprint text NOT NULL,
  attempt integer NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  trino_query_id text,
  redis_result_key text,
  result_expires_at timestamptz,
  error_code text,
  -- 仅经脱敏的诊断信息；不得复制解析失败行 / Excel 单元格 / 查询结果。
  diagnostic_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(diagnostic_json) = 'object'),
  queued_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  completed_at timestamptz,
  deadline_at timestamptz NOT NULL,
  UNIQUE (tenant_id, app_id, id),
  FOREIGN KEY (tenant_id, app_id, dataset_id)
    REFERENCES dataset (tenant_id, app_id, id),
  FOREIGN KEY (tenant_id, app_id, dataset_id, resolved_file_version)
    REFERENCES dataset_file_version (tenant_id, app_id, dataset_id, file_version),
  CHECK (
    (job_kind = 'QUERY_HIVE' AND resolved_file_version IS NULL)
    OR (job_kind IN ('QUERY_FILE', 'INSPECT_FILE') AND resolved_file_version IS NOT NULL)
  ),
  CHECK ((job_kind = 'INSPECT_FILE') OR query_spec_json IS NOT NULL)
);

CREATE INDEX query_job_status_queue_idx
  ON query_job (tenant_id, app_id, status, queued_at);

CREATE INDEX dataset_source_idx
  ON dataset (tenant_id, app_id, data_source_id);

-- 接入实现还需处理：权限表复用现有模型；文件版本与数据源类型一致性；
-- published revision 不可变；字段映射 / parseOptions 版本绑定；jobId 幂等；
-- 元数据事件发布重试；状态转换；JSON 白名单；日志脱敏与任务保留期限。
-- 此提案不包含 DatasetRow、sampleRows、QueryResult 表，也没有 Hive DDL。
