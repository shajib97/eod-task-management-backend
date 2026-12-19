ALTER TABLE task_templates
    ADD COLUMN holiday_only TINYINT AS (schedule_mode = 'holidays') STORED,
    ADD COLUMN holiday_week_of_month TINYINT UNSIGNED NOT NULL DEFAULT 0,
    ADD COLUMN first_due_offset_minutes SMALLINT UNSIGNED NULL,
    ADD UNIQUE KEY uq_template_shift_holiday (name, shift_name, holiday_only);

ALTER TABLE task_templates DROP INDEX uq_template_shift;

-- Seed holiday checklists
-- Existing morning/evening templates are the regular working-day lists.
UPDATE task_templates
SET skip_holidays = 1
WHERE shift_name IN ('morning', 'evening') AND schedule_mode <> 'holidays';

-- Shift A (morning), in worksheet order. Red-marked rows and blank task rows are omitted.
INSERT INTO task_templates (name, shift_name, schedule_mode, weekdays_mask, holiday_week_of_month, recurrence_minutes, first_due_offset_minutes)
VALUES
    ('Check EOD Date carefully', 'morning', 'holidays', 0, 0, NULL, NULL),
    ('Check All BO Export and Import logs from 172.*.*.101 using WinSCP', 'morning', 'holidays', 0, 0, NULL, NULL),
    ('Check messages & spools are Ok for e-statement', 'morning', 'holidays', 0, 0, NULL, NULL),
    ('Do pending EOD tasks (if any), like sync/frac, snap, sending mail', 'morning', 'holidays', 0, 0, NULL, NULL),
    ('Check EOD reports in 5.56', 'morning', 'holidays', 0, 0, NULL, NULL),
    ('Check the status of EMC storage, RP, DD, Networker', 'morning', 'holidays', 0, 0, NULL, NULL),
    ('Check EBL web site address: ebl-bd.com, ebl.com.bd', 'morning', 'holidays', 0, 0, NULL, NULL),
    ('Monitor ATM transaction every 15 minutes', 'morning', 'holidays', 0, 0, 15, NULL),
    ('SMS Monitoring', 'morning', 'holidays', 0, 0, 120, NULL),
    ('Write the LAST_SEND time of ATM Transaction Alert', 'morning', 'holidays', 0, 0, 120, NULL),
    ('Checked via mobile internet', 'morning', 'holidays', 0, 0, 120, 60),
    ('Check network monitoring (Whatsup Gold) and DR cam Recording', 'morning', 'holidays', 0, 0, 120, 60),
    ('Generate Auto BO from 192.*.*.197 Weekly/Monthly on every Saturday', 'morning', 'holidays', 32, 0, NULL, NULL),
    ('Download daily all BO export log and dump to the external HDD (on Friday)', 'morning', 'holidays', 16, 0, NULL, NULL),
    ('Check print last week''s log sheets of Live EOD, CMS EOD on Saturday', 'morning', 'holidays', 32, 0, NULL, NULL),
    ('Check Data Center status every hour', 'morning', 'holidays', 0, 0, 60, NULL),
    ('Data Center device alarm check, update log file and send email', 'morning', 'holidays', 0, 0, NULL, NULL),
    ('All CCTV of DC, DR & FDR check', 'morning', 'holidays', 0, 0, NULL, NULL),
    ('Data Center water leakage check - every third Friday of the month', 'morning', 'holidays', 16, 3, NULL, NULL)
ON DUPLICATE KEY UPDATE id = task_templates.id;

-- Shift B (evening), in worksheet order.
INSERT INTO task_templates (name, shift_name, schedule_mode, weekdays_mask, holiday_week_of_month, recurrence_minutes, first_due_offset_minutes)
VALUES
    ('Monitor ATM transaction every 15 minutes', 'evening', 'holidays', 0, 0, 15, NULL),
    ('SMS Monitoring', 'evening', 'holidays', 0, 0, 15, NULL),
    ('Write the LAST_SEND time of ATM Transaction Alert', 'evening', 'holidays', 0, 0, 15, NULL),
    ('Check Internet banking status', 'evening', 'holidays', 0, 0, NULL, NULL),
    ('Check network monitoring (NMS SYSTEM) and DR cam Recording', 'evening', 'holidays', 0, 0, NULL, NULL),
    ('Check the status of EMC storage, RP, DD, Networker', 'evening', 'holidays', 0, 0, NULL, NULL),
    ('Check EBL web site address: ebl-bd.com, ebl.com.bd', 'evening', 'holidays', 0, 0, NULL, NULL),
    ('Refresh Weekly BO reports for Dealing Room on Friday', 'evening', 'holidays', 16, 0, NULL, NULL),
    ('Check Data Center status every hour', 'evening', 'holidays', 0, 0, 60, NULL),
    ('Take BO reports for bo_reports, SME, Corporate & TSD', 'evening', 'holidays', 0, 0, NULL, NULL),
    ('Check the HK Branch (787) pending, unauth and Close status (Friday Evening)', 'evening', 'holidays', 16, 0, NULL, NULL)
ON DUPLICATE KEY UPDATE id = task_templates.id;
