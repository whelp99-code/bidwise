-- Additive only. Preserve every existing operation, job, checkpoint and quota.
ALTER TABLE ingestion_run DROP CONSTRAINT ingestion_run_operation_id_check;
ALTER TABLE ingestion_run ADD CONSTRAINT ingestion_run_operation_id_check CHECK (
 operation_id IN ('tender-service','tender-goods','tender-construction','award-service','contract-service','tender-foreign','award-goods','award-construction','award-foreign')
);
ALTER TABLE ingestion_scheduler_operation DROP CONSTRAINT ingestion_scheduler_operation_operation_id_check;
ALTER TABLE ingestion_scheduler_operation ADD CONSTRAINT ingestion_scheduler_operation_operation_id_check CHECK (
 operation_id IN ('tender-service','tender-goods','tender-construction','award-service','contract-service','tender-foreign','award-goods','award-construction','award-foreign')
);
-- An account/service denial must not be bypassed by adding a new operation.
-- DENSE_WINDOW is operation-specific, so it does not propagate to other work.
INSERT INTO ingestion_scheduler_operation(operation_id,paused_reason)
 SELECT n.operation_id,CASE WHEN s.paused_reason='PERMANENT_UPSTREAM' THEN s.paused_reason ELSE NULL END
 FROM (VALUES('award-goods'),('award-construction'),('award-foreign')) n(operation_id)
 CROSS JOIN ingestion_scheduler_operation s WHERE s.operation_id='award-service'
 ON CONFLICT(operation_id) DO NOTHING;
