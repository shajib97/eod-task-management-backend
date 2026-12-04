ALTER TABLE shift_report_deliveries
    ADD COLUMN report_tasks JSON NULL AFTER report_body,
    ADD COLUMN attachment_format ENUM('pdf', 'xlsx') NULL AFTER report_tasks;
