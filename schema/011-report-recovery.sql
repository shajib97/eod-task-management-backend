ALTER TABLE email_report_settings
    ADD COLUMN next_report_date DATE NULL,
    ADD COLUMN next_report_shift ENUM('morning', 'evening', 'night') NULL;

ALTER TABLE shift_report_deliveries
    ADD COLUMN verified_at DATETIME NULL;
