ALTER TABLE task_handovers
    ADD COLUMN acknowledged_at DATETIME(3) NULL,
    ADD COLUMN acknowledged_by_user_id VARCHAR(36) NULL,
    ADD COLUMN acknowledged_by_email VARCHAR(255) NULL;
