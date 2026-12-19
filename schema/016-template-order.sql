ALTER TABLE task_templates
    ADD COLUMN display_order INT UNSIGNED NOT NULL DEFAULT 0,
    ADD KEY idx_template_display_order (shift_name, display_order, id);

UPDATE task_templates AS t
JOIN (
    SELECT id, ROW_NUMBER() OVER (
        PARTITION BY shift_name
        ORDER BY CASE WHEN shift_name IN ('morning', 'evening') THEN id END, name, id
    ) AS position
    FROM task_templates
) AS ranked ON ranked.id = t.id
SET t.display_order = ranked.position;

ALTER TABLE shift_tasks ADD COLUMN template_order INT UNSIGNED NULL;

-- Preserve the previous template order for generated morning/evening tasks.
UPDATE shift_tasks AS task
JOIN task_templates AS template ON template.id = task.template_id
SET task.template_order = template.display_order
WHERE task.origin_shift_name IN ('morning', 'evening');
