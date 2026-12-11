ALTER TABLE shift_tasks
    MODIFY COLUMN status ENUM('Pending', 'Completed', 'Blocked') NOT NULL DEFAULT 'Pending',
    ADD COLUMN owner_user_id VARCHAR(36) NULL,
    ADD COLUMN due_at DATETIME NULL,
    ADD COLUMN blocker_reason VARCHAR(500) NULL,
    ADD COLUMN blocker_ticket VARCHAR(120) NULL,
    ADD COLUMN follow_up_revision INT UNSIGNED NOT NULL DEFAULT 0;

ALTER TABLE task_status_history
    MODIFY COLUMN previous_status ENUM('Pending', 'Completed', 'Blocked') NOT NULL,
    MODIFY COLUMN new_status ENUM('Pending', 'Completed', 'Blocked') NOT NULL;
