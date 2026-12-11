CREATE TABLE IF NOT EXISTS checklist_holidays (
    holiday_date DATE NOT NULL PRIMARY KEY,
    name VARCHAR(120) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

ALTER TABLE task_templates
    ADD COLUMN schedule_mode ENUM('daily', 'weekdays', 'month-end', 'holidays') NOT NULL DEFAULT 'daily',
    ADD COLUMN weekdays_mask TINYINT UNSIGNED NOT NULL DEFAULT 0,
    ADD COLUMN skip_holidays BOOLEAN NOT NULL DEFAULT FALSE;
