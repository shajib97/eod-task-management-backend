ALTER TABLE task_handovers
    ADD COLUMN progress_recorded_at_transfer TINYINT NOT NULL DEFAULT 0,
    ADD COLUMN notes_at_transfer TEXT NULL,
    ADD COLUMN started_at_transfer DATETIME NULL;
