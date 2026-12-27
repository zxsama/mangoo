BEGIN IMMEDIATE;

-- Natural, ASCII case-insensitive sort keys for files and folders.
-- Production Rust writes populate `name_sort_key` directly; the triggers below
-- keep raw SQL inserts/updates (and external tooling) consistent automatically.
ALTER TABLE files ADD COLUMN name_sort_key TEXT NOT NULL DEFAULT '';
ALTER TABLE folders ADD COLUMN name_sort_key TEXT NOT NULL DEFAULT '';

UPDATE files
SET name_sort_key = (
    WITH RECURSIVE walk(rem, acc) AS (
        SELECT files.name, ''
        UNION ALL
        SELECT
            CASE WHEN substr(rem, 1, 1) BETWEEN '0' AND '9'
                 THEN ltrim(rem, '0123456789')
                 ELSE CASE WHEN min(
                        CASE WHEN instr(rem,'0')>0 THEN instr(rem,'0') ELSE 999999 END,
                        CASE WHEN instr(rem,'1')>0 THEN instr(rem,'1') ELSE 999999 END,
                        CASE WHEN instr(rem,'2')>0 THEN instr(rem,'2') ELSE 999999 END,
                        CASE WHEN instr(rem,'3')>0 THEN instr(rem,'3') ELSE 999999 END,
                        CASE WHEN instr(rem,'4')>0 THEN instr(rem,'4') ELSE 999999 END,
                        CASE WHEN instr(rem,'5')>0 THEN instr(rem,'5') ELSE 999999 END,
                        CASE WHEN instr(rem,'6')>0 THEN instr(rem,'6') ELSE 999999 END,
                        CASE WHEN instr(rem,'7')>0 THEN instr(rem,'7') ELSE 999999 END,
                        CASE WHEN instr(rem,'8')>0 THEN instr(rem,'8') ELSE 999999 END,
                        CASE WHEN instr(rem,'9')>0 THEN instr(rem,'9') ELSE 999999 END
                      ) = 999999 THEN ''
                      ELSE substr(rem, min(
                        CASE WHEN instr(rem,'0')>0 THEN instr(rem,'0') ELSE 999999 END,
                        CASE WHEN instr(rem,'1')>0 THEN instr(rem,'1') ELSE 999999 END,
                        CASE WHEN instr(rem,'2')>0 THEN instr(rem,'2') ELSE 999999 END,
                        CASE WHEN instr(rem,'3')>0 THEN instr(rem,'3') ELSE 999999 END,
                        CASE WHEN instr(rem,'4')>0 THEN instr(rem,'4') ELSE 999999 END,
                        CASE WHEN instr(rem,'5')>0 THEN instr(rem,'5') ELSE 999999 END,
                        CASE WHEN instr(rem,'6')>0 THEN instr(rem,'6') ELSE 999999 END,
                        CASE WHEN instr(rem,'7')>0 THEN instr(rem,'7') ELSE 999999 END,
                        CASE WHEN instr(rem,'8')>0 THEN instr(rem,'8') ELSE 999999 END,
                        CASE WHEN instr(rem,'9')>0 THEN instr(rem,'9') ELSE 999999 END
                      )) END
            END,
            acc || CASE WHEN substr(rem, 1, 1) BETWEEN '0' AND '9'
                 THEN '0' || printf('%04d', length(ltrim(substr(rem, 1, length(rem) - length(ltrim(rem, '0123456789'))), '0')))
                      || ltrim(substr(rem, 1, length(rem) - length(ltrim(rem, '0123456789'))), '0')
                 ELSE lower(CASE WHEN min(
                        CASE WHEN instr(rem,'0')>0 THEN instr(rem,'0') ELSE 999999 END,
                        CASE WHEN instr(rem,'1')>0 THEN instr(rem,'1') ELSE 999999 END,
                        CASE WHEN instr(rem,'2')>0 THEN instr(rem,'2') ELSE 999999 END,
                        CASE WHEN instr(rem,'3')>0 THEN instr(rem,'3') ELSE 999999 END,
                        CASE WHEN instr(rem,'4')>0 THEN instr(rem,'4') ELSE 999999 END,
                        CASE WHEN instr(rem,'5')>0 THEN instr(rem,'5') ELSE 999999 END,
                        CASE WHEN instr(rem,'6')>0 THEN instr(rem,'6') ELSE 999999 END,
                        CASE WHEN instr(rem,'7')>0 THEN instr(rem,'7') ELSE 999999 END,
                        CASE WHEN instr(rem,'8')>0 THEN instr(rem,'8') ELSE 999999 END,
                        CASE WHEN instr(rem,'9')>0 THEN instr(rem,'9') ELSE 999999 END
                      ) = 999999 THEN rem
                      ELSE substr(rem, 1, min(
                        CASE WHEN instr(rem,'0')>0 THEN instr(rem,'0') ELSE 999999 END,
                        CASE WHEN instr(rem,'1')>0 THEN instr(rem,'1') ELSE 999999 END,
                        CASE WHEN instr(rem,'2')>0 THEN instr(rem,'2') ELSE 999999 END,
                        CASE WHEN instr(rem,'3')>0 THEN instr(rem,'3') ELSE 999999 END,
                        CASE WHEN instr(rem,'4')>0 THEN instr(rem,'4') ELSE 999999 END,
                        CASE WHEN instr(rem,'5')>0 THEN instr(rem,'5') ELSE 999999 END,
                        CASE WHEN instr(rem,'6')>0 THEN instr(rem,'6') ELSE 999999 END,
                        CASE WHEN instr(rem,'7')>0 THEN instr(rem,'7') ELSE 999999 END,
                        CASE WHEN instr(rem,'8')>0 THEN instr(rem,'8') ELSE 999999 END,
                        CASE WHEN instr(rem,'9')>0 THEN instr(rem,'9') ELSE 999999 END
                      ) - 1) END)
            END
        FROM walk WHERE rem <> ''
    )
    SELECT acc || char(0) || files.name FROM walk WHERE rem = ''
)
WHERE name_sort_key = '';

UPDATE folders
SET name_sort_key = (
    WITH RECURSIVE walk(rem, acc) AS (
        SELECT folders.name, ''
        UNION ALL
        SELECT
            CASE WHEN substr(rem, 1, 1) BETWEEN '0' AND '9'
                 THEN ltrim(rem, '0123456789')
                 ELSE CASE WHEN min(
                        CASE WHEN instr(rem,'0')>0 THEN instr(rem,'0') ELSE 999999 END,
                        CASE WHEN instr(rem,'1')>0 THEN instr(rem,'1') ELSE 999999 END,
                        CASE WHEN instr(rem,'2')>0 THEN instr(rem,'2') ELSE 999999 END,
                        CASE WHEN instr(rem,'3')>0 THEN instr(rem,'3') ELSE 999999 END,
                        CASE WHEN instr(rem,'4')>0 THEN instr(rem,'4') ELSE 999999 END,
                        CASE WHEN instr(rem,'5')>0 THEN instr(rem,'5') ELSE 999999 END,
                        CASE WHEN instr(rem,'6')>0 THEN instr(rem,'6') ELSE 999999 END,
                        CASE WHEN instr(rem,'7')>0 THEN instr(rem,'7') ELSE 999999 END,
                        CASE WHEN instr(rem,'8')>0 THEN instr(rem,'8') ELSE 999999 END,
                        CASE WHEN instr(rem,'9')>0 THEN instr(rem,'9') ELSE 999999 END
                      ) = 999999 THEN ''
                      ELSE substr(rem, min(
                        CASE WHEN instr(rem,'0')>0 THEN instr(rem,'0') ELSE 999999 END,
                        CASE WHEN instr(rem,'1')>0 THEN instr(rem,'1') ELSE 999999 END,
                        CASE WHEN instr(rem,'2')>0 THEN instr(rem,'2') ELSE 999999 END,
                        CASE WHEN instr(rem,'3')>0 THEN instr(rem,'3') ELSE 999999 END,
                        CASE WHEN instr(rem,'4')>0 THEN instr(rem,'4') ELSE 999999 END,
                        CASE WHEN instr(rem,'5')>0 THEN instr(rem,'5') ELSE 999999 END,
                        CASE WHEN instr(rem,'6')>0 THEN instr(rem,'6') ELSE 999999 END,
                        CASE WHEN instr(rem,'7')>0 THEN instr(rem,'7') ELSE 999999 END,
                        CASE WHEN instr(rem,'8')>0 THEN instr(rem,'8') ELSE 999999 END,
                        CASE WHEN instr(rem,'9')>0 THEN instr(rem,'9') ELSE 999999 END
                      )) END
            END,
            acc || CASE WHEN substr(rem, 1, 1) BETWEEN '0' AND '9'
                 THEN '0' || printf('%04d', length(ltrim(substr(rem, 1, length(rem) - length(ltrim(rem, '0123456789'))), '0')))
                      || ltrim(substr(rem, 1, length(rem) - length(ltrim(rem, '0123456789'))), '0')
                 ELSE lower(CASE WHEN min(
                        CASE WHEN instr(rem,'0')>0 THEN instr(rem,'0') ELSE 999999 END,
                        CASE WHEN instr(rem,'1')>0 THEN instr(rem,'1') ELSE 999999 END,
                        CASE WHEN instr(rem,'2')>0 THEN instr(rem,'2') ELSE 999999 END,
                        CASE WHEN instr(rem,'3')>0 THEN instr(rem,'3') ELSE 999999 END,
                        CASE WHEN instr(rem,'4')>0 THEN instr(rem,'4') ELSE 999999 END,
                        CASE WHEN instr(rem,'5')>0 THEN instr(rem,'5') ELSE 999999 END,
                        CASE WHEN instr(rem,'6')>0 THEN instr(rem,'6') ELSE 999999 END,
                        CASE WHEN instr(rem,'7')>0 THEN instr(rem,'7') ELSE 999999 END,
                        CASE WHEN instr(rem,'8')>0 THEN instr(rem,'8') ELSE 999999 END,
                        CASE WHEN instr(rem,'9')>0 THEN instr(rem,'9') ELSE 999999 END
                      ) = 999999 THEN rem
                      ELSE substr(rem, 1, min(
                        CASE WHEN instr(rem,'0')>0 THEN instr(rem,'0') ELSE 999999 END,
                        CASE WHEN instr(rem,'1')>0 THEN instr(rem,'1') ELSE 999999 END,
                        CASE WHEN instr(rem,'2')>0 THEN instr(rem,'2') ELSE 999999 END,
                        CASE WHEN instr(rem,'3')>0 THEN instr(rem,'3') ELSE 999999 END,
                        CASE WHEN instr(rem,'4')>0 THEN instr(rem,'4') ELSE 999999 END,
                        CASE WHEN instr(rem,'5')>0 THEN instr(rem,'5') ELSE 999999 END,
                        CASE WHEN instr(rem,'6')>0 THEN instr(rem,'6') ELSE 999999 END,
                        CASE WHEN instr(rem,'7')>0 THEN instr(rem,'7') ELSE 999999 END,
                        CASE WHEN instr(rem,'8')>0 THEN instr(rem,'8') ELSE 999999 END,
                        CASE WHEN instr(rem,'9')>0 THEN instr(rem,'9') ELSE 999999 END
                      ) - 1) END)
            END
        FROM walk WHERE rem <> ''
    )
    SELECT acc || char(0) || folders.name FROM walk WHERE rem = ''
)
WHERE name_sort_key = '';

CREATE TRIGGER trg_files_name_sort_key_insert
AFTER INSERT ON files
WHEN NEW.name_sort_key = ''
BEGIN
    UPDATE files SET name_sort_key = (
        WITH RECURSIVE walk(rem, acc) AS (
            SELECT NEW.name, ''
            UNION ALL
            SELECT
                CASE WHEN substr(rem, 1, 1) BETWEEN '0' AND '9'
                     THEN ltrim(rem, '0123456789')
                     ELSE CASE WHEN min(
                            CASE WHEN instr(rem,'0')>0 THEN instr(rem,'0') ELSE 999999 END,
                            CASE WHEN instr(rem,'1')>0 THEN instr(rem,'1') ELSE 999999 END,
                            CASE WHEN instr(rem,'2')>0 THEN instr(rem,'2') ELSE 999999 END,
                            CASE WHEN instr(rem,'3')>0 THEN instr(rem,'3') ELSE 999999 END,
                            CASE WHEN instr(rem,'4')>0 THEN instr(rem,'4') ELSE 999999 END,
                            CASE WHEN instr(rem,'5')>0 THEN instr(rem,'5') ELSE 999999 END,
                            CASE WHEN instr(rem,'6')>0 THEN instr(rem,'6') ELSE 999999 END,
                            CASE WHEN instr(rem,'7')>0 THEN instr(rem,'7') ELSE 999999 END,
                            CASE WHEN instr(rem,'8')>0 THEN instr(rem,'8') ELSE 999999 END,
                            CASE WHEN instr(rem,'9')>0 THEN instr(rem,'9') ELSE 999999 END
                          ) = 999999 THEN ''
                          ELSE substr(rem, min(
                            CASE WHEN instr(rem,'0')>0 THEN instr(rem,'0') ELSE 999999 END,
                            CASE WHEN instr(rem,'1')>0 THEN instr(rem,'1') ELSE 999999 END,
                            CASE WHEN instr(rem,'2')>0 THEN instr(rem,'2') ELSE 999999 END,
                            CASE WHEN instr(rem,'3')>0 THEN instr(rem,'3') ELSE 999999 END,
                            CASE WHEN instr(rem,'4')>0 THEN instr(rem,'4') ELSE 999999 END,
                            CASE WHEN instr(rem,'5')>0 THEN instr(rem,'5') ELSE 999999 END,
                            CASE WHEN instr(rem,'6')>0 THEN instr(rem,'6') ELSE 999999 END,
                            CASE WHEN instr(rem,'7')>0 THEN instr(rem,'7') ELSE 999999 END,
                            CASE WHEN instr(rem,'8')>0 THEN instr(rem,'8') ELSE 999999 END,
                            CASE WHEN instr(rem,'9')>0 THEN instr(rem,'9') ELSE 999999 END
                          )) END
                END,
                acc || CASE WHEN substr(rem, 1, 1) BETWEEN '0' AND '9'
                     THEN '0' || printf('%04d', length(ltrim(substr(rem, 1, length(rem) - length(ltrim(rem, '0123456789'))), '0')))
                          || ltrim(substr(rem, 1, length(rem) - length(ltrim(rem, '0123456789'))), '0')
                     ELSE lower(CASE WHEN min(
                            CASE WHEN instr(rem,'0')>0 THEN instr(rem,'0') ELSE 999999 END,
                            CASE WHEN instr(rem,'1')>0 THEN instr(rem,'1') ELSE 999999 END,
                            CASE WHEN instr(rem,'2')>0 THEN instr(rem,'2') ELSE 999999 END,
                            CASE WHEN instr(rem,'3')>0 THEN instr(rem,'3') ELSE 999999 END,
                            CASE WHEN instr(rem,'4')>0 THEN instr(rem,'4') ELSE 999999 END,
                            CASE WHEN instr(rem,'5')>0 THEN instr(rem,'5') ELSE 999999 END,
                            CASE WHEN instr(rem,'6')>0 THEN instr(rem,'6') ELSE 999999 END,
                            CASE WHEN instr(rem,'7')>0 THEN instr(rem,'7') ELSE 999999 END,
                            CASE WHEN instr(rem,'8')>0 THEN instr(rem,'8') ELSE 999999 END,
                            CASE WHEN instr(rem,'9')>0 THEN instr(rem,'9') ELSE 999999 END
                          ) = 999999 THEN rem
                          ELSE substr(rem, 1, min(
                            CASE WHEN instr(rem,'0')>0 THEN instr(rem,'0') ELSE 999999 END,
                            CASE WHEN instr(rem,'1')>0 THEN instr(rem,'1') ELSE 999999 END,
                            CASE WHEN instr(rem,'2')>0 THEN instr(rem,'2') ELSE 999999 END,
                            CASE WHEN instr(rem,'3')>0 THEN instr(rem,'3') ELSE 999999 END,
                            CASE WHEN instr(rem,'4')>0 THEN instr(rem,'4') ELSE 999999 END,
                            CASE WHEN instr(rem,'5')>0 THEN instr(rem,'5') ELSE 999999 END,
                            CASE WHEN instr(rem,'6')>0 THEN instr(rem,'6') ELSE 999999 END,
                            CASE WHEN instr(rem,'7')>0 THEN instr(rem,'7') ELSE 999999 END,
                            CASE WHEN instr(rem,'8')>0 THEN instr(rem,'8') ELSE 999999 END,
                            CASE WHEN instr(rem,'9')>0 THEN instr(rem,'9') ELSE 999999 END
                          ) - 1) END)
                END
            FROM walk WHERE rem <> ''
        )
        SELECT acc || char(0) || NEW.name FROM walk WHERE rem = ''
    ) WHERE id = NEW.id;
END;

CREATE TRIGGER trg_files_name_sort_key_update
AFTER UPDATE OF name ON files
WHEN NEW.name <> OLD.name AND NEW.name_sort_key = OLD.name_sort_key
BEGIN
    UPDATE files SET name_sort_key = (
        WITH RECURSIVE walk(rem, acc) AS (
            SELECT NEW.name, ''
            UNION ALL
            SELECT
                CASE WHEN substr(rem, 1, 1) BETWEEN '0' AND '9'
                     THEN ltrim(rem, '0123456789')
                     ELSE CASE WHEN min(
                            CASE WHEN instr(rem,'0')>0 THEN instr(rem,'0') ELSE 999999 END,
                            CASE WHEN instr(rem,'1')>0 THEN instr(rem,'1') ELSE 999999 END,
                            CASE WHEN instr(rem,'2')>0 THEN instr(rem,'2') ELSE 999999 END,
                            CASE WHEN instr(rem,'3')>0 THEN instr(rem,'3') ELSE 999999 END,
                            CASE WHEN instr(rem,'4')>0 THEN instr(rem,'4') ELSE 999999 END,
                            CASE WHEN instr(rem,'5')>0 THEN instr(rem,'5') ELSE 999999 END,
                            CASE WHEN instr(rem,'6')>0 THEN instr(rem,'6') ELSE 999999 END,
                            CASE WHEN instr(rem,'7')>0 THEN instr(rem,'7') ELSE 999999 END,
                            CASE WHEN instr(rem,'8')>0 THEN instr(rem,'8') ELSE 999999 END,
                            CASE WHEN instr(rem,'9')>0 THEN instr(rem,'9') ELSE 999999 END
                          ) = 999999 THEN ''
                          ELSE substr(rem, min(
                            CASE WHEN instr(rem,'0')>0 THEN instr(rem,'0') ELSE 999999 END,
                            CASE WHEN instr(rem,'1')>0 THEN instr(rem,'1') ELSE 999999 END,
                            CASE WHEN instr(rem,'2')>0 THEN instr(rem,'2') ELSE 999999 END,
                            CASE WHEN instr(rem,'3')>0 THEN instr(rem,'3') ELSE 999999 END,
                            CASE WHEN instr(rem,'4')>0 THEN instr(rem,'4') ELSE 999999 END,
                            CASE WHEN instr(rem,'5')>0 THEN instr(rem,'5') ELSE 999999 END,
                            CASE WHEN instr(rem,'6')>0 THEN instr(rem,'6') ELSE 999999 END,
                            CASE WHEN instr(rem,'7')>0 THEN instr(rem,'7') ELSE 999999 END,
                            CASE WHEN instr(rem,'8')>0 THEN instr(rem,'8') ELSE 999999 END,
                            CASE WHEN instr(rem,'9')>0 THEN instr(rem,'9') ELSE 999999 END
                          )) END
                END,
                acc || CASE WHEN substr(rem, 1, 1) BETWEEN '0' AND '9'
                     THEN '0' || printf('%04d', length(ltrim(substr(rem, 1, length(rem) - length(ltrim(rem, '0123456789'))), '0')))
                          || ltrim(substr(rem, 1, length(rem) - length(ltrim(rem, '0123456789'))), '0')
                     ELSE lower(CASE WHEN min(
                            CASE WHEN instr(rem,'0')>0 THEN instr(rem,'0') ELSE 999999 END,
                            CASE WHEN instr(rem,'1')>0 THEN instr(rem,'1') ELSE 999999 END,
                            CASE WHEN instr(rem,'2')>0 THEN instr(rem,'2') ELSE 999999 END,
                            CASE WHEN instr(rem,'3')>0 THEN instr(rem,'3') ELSE 999999 END,
                            CASE WHEN instr(rem,'4')>0 THEN instr(rem,'4') ELSE 999999 END,
                            CASE WHEN instr(rem,'5')>0 THEN instr(rem,'5') ELSE 999999 END,
                            CASE WHEN instr(rem,'6')>0 THEN instr(rem,'6') ELSE 999999 END,
                            CASE WHEN instr(rem,'7')>0 THEN instr(rem,'7') ELSE 999999 END,
                            CASE WHEN instr(rem,'8')>0 THEN instr(rem,'8') ELSE 999999 END,
                            CASE WHEN instr(rem,'9')>0 THEN instr(rem,'9') ELSE 999999 END
                          ) = 999999 THEN rem
                          ELSE substr(rem, 1, min(
                            CASE WHEN instr(rem,'0')>0 THEN instr(rem,'0') ELSE 999999 END,
                            CASE WHEN instr(rem,'1')>0 THEN instr(rem,'1') ELSE 999999 END,
                            CASE WHEN instr(rem,'2')>0 THEN instr(rem,'2') ELSE 999999 END,
                            CASE WHEN instr(rem,'3')>0 THEN instr(rem,'3') ELSE 999999 END,
                            CASE WHEN instr(rem,'4')>0 THEN instr(rem,'4') ELSE 999999 END,
                            CASE WHEN instr(rem,'5')>0 THEN instr(rem,'5') ELSE 999999 END,
                            CASE WHEN instr(rem,'6')>0 THEN instr(rem,'6') ELSE 999999 END,
                            CASE WHEN instr(rem,'7')>0 THEN instr(rem,'7') ELSE 999999 END,
                            CASE WHEN instr(rem,'8')>0 THEN instr(rem,'8') ELSE 999999 END,
                            CASE WHEN instr(rem,'9')>0 THEN instr(rem,'9') ELSE 999999 END
                          ) - 1) END)
                END
            FROM walk WHERE rem <> ''
        )
        SELECT acc || char(0) || NEW.name FROM walk WHERE rem = ''
    ) WHERE id = NEW.id;
END;

CREATE TRIGGER trg_folders_name_sort_key_insert
AFTER INSERT ON folders
WHEN NEW.name_sort_key = ''
BEGIN
    UPDATE folders SET name_sort_key = (
        WITH RECURSIVE walk(rem, acc) AS (
            SELECT NEW.name, ''
            UNION ALL
            SELECT
                CASE WHEN substr(rem, 1, 1) BETWEEN '0' AND '9'
                     THEN ltrim(rem, '0123456789')
                     ELSE CASE WHEN min(
                            CASE WHEN instr(rem,'0')>0 THEN instr(rem,'0') ELSE 999999 END,
                            CASE WHEN instr(rem,'1')>0 THEN instr(rem,'1') ELSE 999999 END,
                            CASE WHEN instr(rem,'2')>0 THEN instr(rem,'2') ELSE 999999 END,
                            CASE WHEN instr(rem,'3')>0 THEN instr(rem,'3') ELSE 999999 END,
                            CASE WHEN instr(rem,'4')>0 THEN instr(rem,'4') ELSE 999999 END,
                            CASE WHEN instr(rem,'5')>0 THEN instr(rem,'5') ELSE 999999 END,
                            CASE WHEN instr(rem,'6')>0 THEN instr(rem,'6') ELSE 999999 END,
                            CASE WHEN instr(rem,'7')>0 THEN instr(rem,'7') ELSE 999999 END,
                            CASE WHEN instr(rem,'8')>0 THEN instr(rem,'8') ELSE 999999 END,
                            CASE WHEN instr(rem,'9')>0 THEN instr(rem,'9') ELSE 999999 END
                          ) = 999999 THEN ''
                          ELSE substr(rem, min(
                            CASE WHEN instr(rem,'0')>0 THEN instr(rem,'0') ELSE 999999 END,
                            CASE WHEN instr(rem,'1')>0 THEN instr(rem,'1') ELSE 999999 END,
                            CASE WHEN instr(rem,'2')>0 THEN instr(rem,'2') ELSE 999999 END,
                            CASE WHEN instr(rem,'3')>0 THEN instr(rem,'3') ELSE 999999 END,
                            CASE WHEN instr(rem,'4')>0 THEN instr(rem,'4') ELSE 999999 END,
                            CASE WHEN instr(rem,'5')>0 THEN instr(rem,'5') ELSE 999999 END,
                            CASE WHEN instr(rem,'6')>0 THEN instr(rem,'6') ELSE 999999 END,
                            CASE WHEN instr(rem,'7')>0 THEN instr(rem,'7') ELSE 999999 END,
                            CASE WHEN instr(rem,'8')>0 THEN instr(rem,'8') ELSE 999999 END,
                            CASE WHEN instr(rem,'9')>0 THEN instr(rem,'9') ELSE 999999 END
                          )) END
                END,
                acc || CASE WHEN substr(rem, 1, 1) BETWEEN '0' AND '9'
                     THEN '0' || printf('%04d', length(ltrim(substr(rem, 1, length(rem) - length(ltrim(rem, '0123456789'))), '0')))
                          || ltrim(substr(rem, 1, length(rem) - length(ltrim(rem, '0123456789'))), '0')
                     ELSE lower(CASE WHEN min(
                            CASE WHEN instr(rem,'0')>0 THEN instr(rem,'0') ELSE 999999 END,
                            CASE WHEN instr(rem,'1')>0 THEN instr(rem,'1') ELSE 999999 END,
                            CASE WHEN instr(rem,'2')>0 THEN instr(rem,'2') ELSE 999999 END,
                            CASE WHEN instr(rem,'3')>0 THEN instr(rem,'3') ELSE 999999 END,
                            CASE WHEN instr(rem,'4')>0 THEN instr(rem,'4') ELSE 999999 END,
                            CASE WHEN instr(rem,'5')>0 THEN instr(rem,'5') ELSE 999999 END,
                            CASE WHEN instr(rem,'6')>0 THEN instr(rem,'6') ELSE 999999 END,
                            CASE WHEN instr(rem,'7')>0 THEN instr(rem,'7') ELSE 999999 END,
                            CASE WHEN instr(rem,'8')>0 THEN instr(rem,'8') ELSE 999999 END,
                            CASE WHEN instr(rem,'9')>0 THEN instr(rem,'9') ELSE 999999 END
                          ) = 999999 THEN rem
                          ELSE substr(rem, 1, min(
                            CASE WHEN instr(rem,'0')>0 THEN instr(rem,'0') ELSE 999999 END,
                            CASE WHEN instr(rem,'1')>0 THEN instr(rem,'1') ELSE 999999 END,
                            CASE WHEN instr(rem,'2')>0 THEN instr(rem,'2') ELSE 999999 END,
                            CASE WHEN instr(rem,'3')>0 THEN instr(rem,'3') ELSE 999999 END,
                            CASE WHEN instr(rem,'4')>0 THEN instr(rem,'4') ELSE 999999 END,
                            CASE WHEN instr(rem,'5')>0 THEN instr(rem,'5') ELSE 999999 END,
                            CASE WHEN instr(rem,'6')>0 THEN instr(rem,'6') ELSE 999999 END,
                            CASE WHEN instr(rem,'7')>0 THEN instr(rem,'7') ELSE 999999 END,
                            CASE WHEN instr(rem,'8')>0 THEN instr(rem,'8') ELSE 999999 END,
                            CASE WHEN instr(rem,'9')>0 THEN instr(rem,'9') ELSE 999999 END
                          ) - 1) END)
                END
            FROM walk WHERE rem <> ''
        )
        SELECT acc || char(0) || NEW.name FROM walk WHERE rem = ''
    ) WHERE id = NEW.id;
END;

CREATE TRIGGER trg_folders_name_sort_key_update
AFTER UPDATE OF name ON folders
WHEN NEW.name <> OLD.name AND NEW.name_sort_key = OLD.name_sort_key
BEGIN
    UPDATE folders SET name_sort_key = (
        WITH RECURSIVE walk(rem, acc) AS (
            SELECT NEW.name, ''
            UNION ALL
            SELECT
                CASE WHEN substr(rem, 1, 1) BETWEEN '0' AND '9'
                     THEN ltrim(rem, '0123456789')
                     ELSE CASE WHEN min(
                            CASE WHEN instr(rem,'0')>0 THEN instr(rem,'0') ELSE 999999 END,
                            CASE WHEN instr(rem,'1')>0 THEN instr(rem,'1') ELSE 999999 END,
                            CASE WHEN instr(rem,'2')>0 THEN instr(rem,'2') ELSE 999999 END,
                            CASE WHEN instr(rem,'3')>0 THEN instr(rem,'3') ELSE 999999 END,
                            CASE WHEN instr(rem,'4')>0 THEN instr(rem,'4') ELSE 999999 END,
                            CASE WHEN instr(rem,'5')>0 THEN instr(rem,'5') ELSE 999999 END,
                            CASE WHEN instr(rem,'6')>0 THEN instr(rem,'6') ELSE 999999 END,
                            CASE WHEN instr(rem,'7')>0 THEN instr(rem,'7') ELSE 999999 END,
                            CASE WHEN instr(rem,'8')>0 THEN instr(rem,'8') ELSE 999999 END,
                            CASE WHEN instr(rem,'9')>0 THEN instr(rem,'9') ELSE 999999 END
                          ) = 999999 THEN ''
                          ELSE substr(rem, min(
                            CASE WHEN instr(rem,'0')>0 THEN instr(rem,'0') ELSE 999999 END,
                            CASE WHEN instr(rem,'1')>0 THEN instr(rem,'1') ELSE 999999 END,
                            CASE WHEN instr(rem,'2')>0 THEN instr(rem,'2') ELSE 999999 END,
                            CASE WHEN instr(rem,'3')>0 THEN instr(rem,'3') ELSE 999999 END,
                            CASE WHEN instr(rem,'4')>0 THEN instr(rem,'4') ELSE 999999 END,
                            CASE WHEN instr(rem,'5')>0 THEN instr(rem,'5') ELSE 999999 END,
                            CASE WHEN instr(rem,'6')>0 THEN instr(rem,'6') ELSE 999999 END,
                            CASE WHEN instr(rem,'7')>0 THEN instr(rem,'7') ELSE 999999 END,
                            CASE WHEN instr(rem,'8')>0 THEN instr(rem,'8') ELSE 999999 END,
                            CASE WHEN instr(rem,'9')>0 THEN instr(rem,'9') ELSE 999999 END
                          )) END
                END,
                acc || CASE WHEN substr(rem, 1, 1) BETWEEN '0' AND '9'
                     THEN '0' || printf('%04d', length(ltrim(substr(rem, 1, length(rem) - length(ltrim(rem, '0123456789'))), '0')))
                          || ltrim(substr(rem, 1, length(rem) - length(ltrim(rem, '0123456789'))), '0')
                     ELSE lower(CASE WHEN min(
                            CASE WHEN instr(rem,'0')>0 THEN instr(rem,'0') ELSE 999999 END,
                            CASE WHEN instr(rem,'1')>0 THEN instr(rem,'1') ELSE 999999 END,
                            CASE WHEN instr(rem,'2')>0 THEN instr(rem,'2') ELSE 999999 END,
                            CASE WHEN instr(rem,'3')>0 THEN instr(rem,'3') ELSE 999999 END,
                            CASE WHEN instr(rem,'4')>0 THEN instr(rem,'4') ELSE 999999 END,
                            CASE WHEN instr(rem,'5')>0 THEN instr(rem,'5') ELSE 999999 END,
                            CASE WHEN instr(rem,'6')>0 THEN instr(rem,'6') ELSE 999999 END,
                            CASE WHEN instr(rem,'7')>0 THEN instr(rem,'7') ELSE 999999 END,
                            CASE WHEN instr(rem,'8')>0 THEN instr(rem,'8') ELSE 999999 END,
                            CASE WHEN instr(rem,'9')>0 THEN instr(rem,'9') ELSE 999999 END
                          ) = 999999 THEN rem
                          ELSE substr(rem, 1, min(
                            CASE WHEN instr(rem,'0')>0 THEN instr(rem,'0') ELSE 999999 END,
                            CASE WHEN instr(rem,'1')>0 THEN instr(rem,'1') ELSE 999999 END,
                            CASE WHEN instr(rem,'2')>0 THEN instr(rem,'2') ELSE 999999 END,
                            CASE WHEN instr(rem,'3')>0 THEN instr(rem,'3') ELSE 999999 END,
                            CASE WHEN instr(rem,'4')>0 THEN instr(rem,'4') ELSE 999999 END,
                            CASE WHEN instr(rem,'5')>0 THEN instr(rem,'5') ELSE 999999 END,
                            CASE WHEN instr(rem,'6')>0 THEN instr(rem,'6') ELSE 999999 END,
                            CASE WHEN instr(rem,'7')>0 THEN instr(rem,'7') ELSE 999999 END,
                            CASE WHEN instr(rem,'8')>0 THEN instr(rem,'8') ELSE 999999 END,
                            CASE WHEN instr(rem,'9')>0 THEN instr(rem,'9') ELSE 999999 END
                          ) - 1) END)
                END
            FROM walk WHERE rem <> ''
        )
        SELECT acc || char(0) || NEW.name FROM walk WHERE rem = ''
    ) WHERE id = NEW.id;
END;

CREATE INDEX idx_folders_parent_status_natural_name_id
    ON folders(parent_id, status, name_sort_key ASC, id ASC);
CREATE INDEX idx_files_folder_status_natural_name_id
    ON files(folder_id, status, name_sort_key ASC, id ASC);
CREATE INDEX idx_files_root_status_natural_name_id
    ON files(root_id, status, name_sort_key ASC, id ASC);
CREATE INDEX idx_files_global_natural_name_id
    ON files(status, name_sort_key ASC, id ASC, root_id);
CREATE INDEX idx_files_browse_folder_natural_name
    ON files(folder_id, status, browse_kind, name_sort_key ASC);
CREATE INDEX idx_files_browse_root_natural_name
    ON files(root_id, status, browse_kind, name_sort_key ASC);
CREATE INDEX idx_files_browse_natural_name
    ON files(status, browse_kind, name_sort_key ASC, id, root_id);

-- Prioritize newest viewport requests over previously yielded attempts.
DROP INDEX idx_tasks_pending_thumb_foreground;
CREATE INDEX idx_tasks_pending_thumb_foreground
    ON tasks(priority DESC, updated_at DESC, id DESC, file_id)
    WHERE kind = 'thumbnail' AND status = 'pending' AND priority > 0;

-- Regenerate pre-upgrade video grid posters so they pick a multi-second frame,
-- use the short-side 320px resolution, and record source video dimensions.
DELETE FROM thumb_blobs
 WHERE profile = 'grid_320'
   AND file_id IN (SELECT id FROM files WHERE browse_kind = 2);
DELETE FROM thumbs
 WHERE profile = 'grid_320'
   AND file_id IN (SELECT id FROM files WHERE browse_kind = 2);

INSERT INTO schema_migrations(version, name, applied_at)
VALUES (55, 'natural_name_sort', unixepoch());

COMMIT;
