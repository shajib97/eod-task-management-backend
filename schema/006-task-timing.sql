ALTER TABLE shift_tasks
    MODIFY COLUMN status ENUM('Pending', 'Completed', 'Blocked', 'In progress') NOT NULL DEFAULT 'Pending',
    ADD COLUMN started_at DATETIME NULL AFTER completed_at;

ALTER TABLE task_status_history
    MODIFY COLUMN previous_status ENUM('Pending', 'Completed', 'Blocked', 'In progress') NOT NULL,
    MODIFY COLUMN new_status ENUM('Pending', 'Completed', 'Blocked', 'In progress') NOT NULL;
