ALTER TABLE tender_supplement_snapshot DROP CONSTRAINT tender_supplement_snapshot_kind_check;
ALTER TABLE tender_supplement_snapshot ADD CONSTRAINT tender_supplement_snapshot_kind_check CHECK (kind IN ('regions','licenses','opening'));
ALTER TABLE tender_supplement_run DROP CONSTRAINT tender_supplement_run_kind_check;
ALTER TABLE tender_supplement_run ADD CONSTRAINT tender_supplement_run_kind_check CHECK (kind IN ('regions','licenses','opening'));
