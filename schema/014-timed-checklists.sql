ALTER TABLE task_templates
    ADD COLUMN deadline_time TIME NULL,
    ADD COLUMN recurrence_minutes SMALLINT UNSIGNED NULL;

ALTER TABLE shift_tasks
    ADD COLUMN occurrence_no SMALLINT UNSIGNED NOT NULL DEFAULT 0,
    ADD COLUMN scheduled_at DATETIME NULL,
    ADD UNIQUE KEY uq_task_template_occurrence (template_id, origin_shift_date, origin_shift_name, occurrence_no);

ALTER TABLE shift_tasks DROP INDEX uq_task_template_origin;

-- Apply the established operational timings to the existing matching checklist templates.
UPDATE task_templates
SET deadline_time = '09:00:00'
WHERE shift_name = 'morning' AND name LIKE 'Stop and start XMM (% before 9:00 AM'
  AND deadline_time IS NULL AND recurrence_minutes IS NULL;

UPDATE task_templates
SET deadline_time = '13:00:00'
WHERE shift_name = 'morning' AND name = 'Generate the SWIFT HK LASER print at 1:00 PM'
  AND deadline_time IS NULL AND recurrence_minutes IS NULL;

UPDATE task_templates
SET recurrence_minutes = 15
WHERE shift_name = 'evening' AND name IN ('SMS Monitoring (Every 15 minutes)', 'Remaining open branches reminder for every 15min')
  AND deadline_time IS NULL AND recurrence_minutes IS NULL;

UPDATE task_templates
SET recurrence_minutes = 60
WHERE ((shift_name = 'morning' AND name = 'Check data center status every hour (EMC, XTREME IO Storages, Data Domain, Recovery Point)')
    OR (shift_name = 'evening' AND name = 'Check Data Center & Other Services status in every 1 hours'))
  AND deadline_time IS NULL AND recurrence_minutes IS NULL;
