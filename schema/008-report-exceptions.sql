ALTER TABLE task_handovers
    ADD COLUMN status_at_transfer ENUM('Pending', 'Blocked', 'In progress') NULL,
    ADD COLUMN due_at_transfer DATETIME NULL,
    ADD COLUMN owner_at_transfer VARCHAR(36) NULL,
    ADD COLUMN blocker_reason_at_transfer VARCHAR(500) NULL,
    ADD COLUMN blocker_ticket_at_transfer VARCHAR(120) NULL;
