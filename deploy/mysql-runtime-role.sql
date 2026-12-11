-- Run as a MySQL administrator after applying the schema migrations.
-- Adjust the schema name if the deployment uses another database.
-- In DBeaver, clear the selection and use Execute SQL Script (Alt+X).
CREATE ROLE IF NOT EXISTS 'eod_runtime';

GRANT SELECT, INSERT, UPDATE, DELETE ON `eod_task_management`.`user` TO 'eod_runtime';
GRANT SELECT, INSERT, UPDATE, DELETE ON `eod_task_management`.`session` TO 'eod_runtime';
GRANT SELECT, INSERT, UPDATE, DELETE ON `eod_task_management`.`account` TO 'eod_runtime';
GRANT SELECT, INSERT, UPDATE, DELETE ON `eod_task_management`.`verification` TO 'eod_runtime';
GRANT SELECT, INSERT, UPDATE, DELETE ON `eod_task_management`.`auth_rate_limit` TO 'eod_runtime';
GRANT SELECT, INSERT, UPDATE, DELETE ON `eod_task_management`.`task_templates` TO 'eod_runtime';
GRANT SELECT, INSERT, UPDATE, DELETE ON `eod_task_management`.`shift_tasks` TO 'eod_runtime';
GRANT SELECT, INSERT, UPDATE, DELETE ON `eod_task_management`.`allowed_emails` TO 'eod_runtime';
GRANT SELECT, INSERT, UPDATE, DELETE ON `eod_task_management`.`email_report_settings` TO 'eod_runtime';
GRANT SELECT, INSERT, UPDATE, DELETE ON `eod_task_management`.`shift_report_deliveries` TO 'eod_runtime';
GRANT SELECT, INSERT, UPDATE, DELETE ON `eod_task_management`.`task_handovers` TO 'eod_runtime';
GRANT SELECT, INSERT, UPDATE, DELETE ON `eod_task_management`.`task_status_history` TO 'eod_runtime';
GRANT SELECT, INSERT, UPDATE, DELETE ON `eod_task_management`.`checklist_holidays` TO 'eod_runtime';
GRANT SELECT, INSERT ON `eod_task_management`.`audit_events` TO 'eod_runtime';

-- Example cutover for the localhost app account. Confirm its current grants first.
-- GRANT 'eod_runtime' TO 'eod_app'@'127.0.0.1';
-- SET DEFAULT ROLE 'eod_runtime' TO 'eod_app'@'127.0.0.1';
-- REVOKE SELECT, INSERT, UPDATE, DELETE ON `eod_task_management`.* FROM 'eod_app'@'127.0.0.1';
