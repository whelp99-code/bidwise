-- NULL preserves UNKNOWN for historical runs; never infer their query basis.
ALTER TABLE ingestion_run ADD COLUMN query_divisions smallint[];
ALTER TABLE ingestion_run ADD CONSTRAINT ingestion_run_query_divisions_valid
  CHECK (query_divisions IS NULL OR query_divisions = ARRAY[1]::smallint[] OR query_divisions = ARRAY[1,3]::smallint[]);
