ALTER TABLE ingestion_run DROP CONSTRAINT ingestion_run_operation_id_check;
ALTER TABLE ingestion_run ADD CONSTRAINT ingestion_run_operation_id_check CHECK (operation_id IN ('tender-service','tender-goods','tender-construction','award-service','contract-service','tender-foreign'));
ALTER TABLE ingestion_scheduler_operation DROP CONSTRAINT ingestion_scheduler_operation_operation_id_check;
ALTER TABLE ingestion_scheduler_operation ADD CONSTRAINT ingestion_scheduler_operation_operation_id_check CHECK (operation_id IN ('tender-service','tender-goods','tender-construction','award-service','contract-service','tender-foreign'));
INSERT INTO ingestion_scheduler_operation(operation_id) VALUES ('tender-foreign') ON CONFLICT DO NOTHING;
