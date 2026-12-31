use crate::decode::formats::FILE_FORMATS;
use rusqlite::types::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FileGroup {
    Image,
    Video,
    Audio,
    Document,
    Code,
    Web,
    Archive,
    Other,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct FileFilters {
    pub file_groups: Vec<FileGroup>,
    pub extensions: Vec<String>,
    pub excluded_extensions: Vec<String>,
    pub excluded_file_terms: Vec<String>,
    pub excluded_folder_terms: Vec<String>,
    pub min_bytes: Option<i64>,
    pub max_bytes: Option<i64>,
    pub modified_since: Option<i64>,
    pub untagged: bool,
    pub unrated: bool,
}

const EXT: &str = "lower(ltrim(files.ext, '.'))";

fn matches_any(column: &str, values: &[impl AsRef<str>], parameters: &mut Vec<Value>) -> String {
    let placeholders = std::iter::repeat_n("?", values.len())
        .collect::<Vec<_>>()
        .join(",");
    parameters.extend(values.iter().map(|v| Value::Text(v.as_ref().to_owned())));
    format!("{column} IN ({placeholders})")
}

impl FileFilters {
    pub(super) fn artwork_extensions() -> &'static [String] {
        &FILE_FORMATS.artwork
    }

    pub(super) fn single_media_group_only(&self) -> Option<FileGroup> {
        if self.file_groups.is_empty()
            || !self.extensions.is_empty()
            || !self.excluded_extensions.is_empty()
            || !self.excluded_file_terms.is_empty()
            || !self.excluded_folder_terms.is_empty()
            || self.min_bytes.is_some()
            || self.max_bytes.is_some()
            || self.modified_since.is_some()
            || self.untagged
            || self.unrated
        {
            return None;
        }
        let first = self.file_groups[0];
        if matches!(first, FileGroup::Image | FileGroup::Video)
            && self.file_groups.iter().all(|group| *group == first)
        {
            Some(first)
        } else {
            None
        }
    }

    pub(super) fn matches_by_extension(&self) -> bool {
        !self.extensions.is_empty()
            || (!self.file_groups.is_empty()
                && self.file_groups.iter().all(|group| {
                    !matches!(
                        group,
                        FileGroup::Image | FileGroup::Video | FileGroup::Other
                    )
                }))
    }

    pub(super) fn only_excluded_extensions(&self) -> bool {
        !self.excluded_extensions.is_empty()
            && self.file_groups.is_empty()
            && self.extensions.is_empty()
            && self.excluded_file_terms.is_empty()
            && self.excluded_folder_terms.is_empty()
            && self.min_bytes.is_none()
            && self.max_bytes.is_none()
            && self.modified_since.is_none()
            && !self.untagged
            && !self.unrated
    }

    pub(super) fn only_excluded_folder_terms(&self) -> bool {
        !self.excluded_folder_terms.is_empty()
            && self.file_groups.is_empty()
            && self.extensions.is_empty()
            && self.excluded_extensions.is_empty()
            && self.excluded_file_terms.is_empty()
            && self.min_bytes.is_none()
            && self.max_bytes.is_none()
            && self.modified_since.is_none()
            && !self.untagged
            && !self.unrated
    }

    pub(super) fn only_excluded_file_terms(&self) -> bool {
        !self.excluded_file_terms.is_empty()
            && self.file_groups.is_empty()
            && self.extensions.is_empty()
            && self.excluded_extensions.is_empty()
            && self.excluded_folder_terms.is_empty()
            && self.min_bytes.is_none()
            && self.max_bytes.is_none()
            && self.modified_since.is_none()
            && !self.untagged
            && !self.unrated
    }

    pub(super) fn only_untagged(&self) -> bool {
        self.untagged
            && self.file_groups.is_empty()
            && self.extensions.is_empty()
            && self.excluded_extensions.is_empty()
            && self.excluded_file_terms.is_empty()
            && self.excluded_folder_terms.is_empty()
            && self.min_bytes.is_none()
            && self.max_bytes.is_none()
            && self.modified_since.is_none()
            && !self.unrated
    }

    pub(super) fn only_unrated(&self) -> bool {
        self.unrated
            && self.file_groups.is_empty()
            && self.extensions.is_empty()
            && self.excluded_extensions.is_empty()
            && self.excluded_file_terms.is_empty()
            && self.excluded_folder_terms.is_empty()
            && self.min_bytes.is_none()
            && self.max_bytes.is_none()
            && self.modified_since.is_none()
            && !self.untagged
    }

    pub(super) fn canonical_fingerprint(&self) -> String {
        let mut groups: Vec<&'static str> = self
            .file_groups
            .iter()
            .map(|group| match group {
                FileGroup::Image => "image",
                FileGroup::Video => "video",
                FileGroup::Audio => "audio",
                FileGroup::Document => "document",
                FileGroup::Code => "code",
                FileGroup::Web => "web",
                FileGroup::Archive => "archive",
                FileGroup::Other => "other",
            })
            .collect();
        groups.sort_unstable();
        groups.dedup();

        let mut extensions = self.extensions.clone();
        extensions.sort_unstable();
        extensions.dedup();

        let mut excluded_extensions = self.excluded_extensions.clone();
        excluded_extensions.sort_unstable();
        excluded_extensions.dedup();

        let mut excluded_file_terms = self.excluded_file_terms.clone();
        excluded_file_terms.sort_unstable();
        excluded_file_terms.dedup();

        let mut excluded_folder_terms = self.excluded_folder_terms.clone();
        excluded_folder_terms.sort_unstable();
        excluded_folder_terms.dedup();

        let min_b = self.min_bytes.map(|v| v.to_string()).unwrap_or_default();
        let max_b = self.max_bytes.map(|v| v.to_string()).unwrap_or_default();
        let mod_since = self
            .modified_since
            .map(|v| v.to_string())
            .unwrap_or_default();

        // Prefix with "\0filt\0" so this key can never collide with broad-name-search
        // keys (which are non-empty tokens joined by "\0").
        format!(
            "\0filt\0{}\x1f{}\x1f{}\x1f{}\x1f{}\x1f{min_b}\x1f{max_b}\x1f{mod_since}\x1f{}\x1f{}",
            groups.join(","),
            extensions.join(","),
            excluded_extensions.join(","),
            excluded_file_terms.join("\x1e"),
            excluded_folder_terms.join("\x1e"),
            u8::from(self.untagged),
            u8::from(self.unrated),
        )
    }

    pub(super) fn append_predicates_with_flags(
        &self,
        predicates: &mut Vec<String>,
        parameters: &mut Vec<Value>,
        skip_untagged: bool,
        skip_unrated: bool,
    ) {
        if !self.file_groups.is_empty() {
            predicates.push(self.group_predicate(parameters));
        }
        if !self.extensions.is_empty() {
            predicates.push(matches_any(EXT, &self.extensions, parameters));
        }
        if !self.excluded_extensions.is_empty() {
            predicates.push(format!(
                "NOT ({})",
                matches_any(EXT, &self.excluded_extensions, parameters)
            ));
        }
        for term in &self.excluded_file_terms {
            predicates.push("instr(lower(files.name), ?) = 0".into());
            parameters.push(Value::Text(term.clone()));
        }
        for (value, predicate) in [
            (self.min_bytes, "files.size >= ?"),
            (self.max_bytes, "files.size <= ?"),
            (self.modified_since, "files.mtime >= ?"),
        ] {
            if let Some(n) = value {
                predicates.push(predicate.into());
                parameters.push(Value::Integer(n));
            }
        }
        if self.untagged && !skip_untagged {
            predicates.push("NOT EXISTS (SELECT 1 FROM file_tags WHERE file_id = files.id)".into());
        }
        if self.unrated && !skip_unrated {
            predicates.push("user_metadata.rating IS NULL".into());
        }
    }

    fn group_predicate(&self, parameters: &mut Vec<Value>) -> String {
        use FileGroup::*;
        let mut clauses = Vec::new();
        if self.file_groups.contains(&Image) {
            clauses.push("files.browse_kind = 1".to_owned());
        }
        if self.file_groups.contains(&Video) {
            clauses.push("files.browse_kind = 2".to_owned());
        }

        // Detected images and videos take priority, including MPEG streams named .ts.
        // With Other selected, exclude just the remaining unselected groups.
        let inverse = self.file_groups.contains(&Other);
        let matches = |group| self.file_groups.contains(&group) != inverse;
        let f = &*FILE_FORMATS;
        let mut extensions = Vec::new();
        for (group, list) in [
            (Image, &f.artwork),
            (Audio, &f.audio),
            (Archive, &f.archive),
            (Document, &f.document),
            (Document, &f.plain),
            (Web, &f.pages),
            (Web, &f.links),
            (Code, &f.code),
        ] {
            if matches(group) {
                extensions.extend(list.iter().map(String::as_str));
            }
        }
        if !extensions.is_empty() {
            // Keep a single indexed extension lookup for named sources. Only
            // their extra suffixes (including no suffix) need a name check.
            let mut named = Vec::new();
            if matches(Code) {
                for name in &f.names {
                    let suffix = std::path::Path::new(name)
                        .extension()
                        .and_then(|ext| ext.to_str())
                        .unwrap_or("");
                    if !extensions.contains(&suffix) {
                        named.push(suffix);
                        extensions.push(suffix);
                    }
                }
            }
            let mut predicate = matches_any(EXT, &extensions, parameters);
            if !named.is_empty() {
                let extra = matches_any(EXT, &named, parameters);
                let names = matches_any("lower(files.name)", &f.names, parameters);
                predicate = format!("({predicate} AND (NOT ({extra}) OR {names}))");
            } else if matches(Document) {
                // CMakeLists.txt is code even though ordinary .txt files are documents.
                let names = matches_any("lower(files.name)", &f.names, parameters);
                predicate = format!("({predicate} AND NOT {names})");
            }
            if inverse {
                predicate = format!("NOT ({predicate})");
            }
            clauses.push(format!("(files.browse_kind = 0 AND {predicate})"));
        } else if inverse {
            clauses.push("files.browse_kind = 0".to_owned());
        }
        format!("({})", clauses.join(" OR "))
    }
}

#[test]
#[ignore = "manual filtered catalog measurement"]
fn filtered_catalog_measurement() {
    use super::{Database, SearchQuery};
    use std::time::Instant;

    let db = Database::open_in_memory().unwrap();
    db.apply_migrations().unwrap();
    db.connection
        .execute_batch(
            "INSERT INTO roots(id,path,display_name,created_at) VALUES(1,'sample','Sample',1);
         INSERT INTO folders(id,root_id,name,path_hash) VALUES(1,1,'','root');
         WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<30000)
         INSERT INTO files(id,root_id,folder_id,name,ext,size,mtime,status,browse_kind)
         SELECT x,1,1,CASE WHEN x=16 THEN 'Dockerfile' ELSE 'asset-'||(x*31847%70019) END,
           CASE WHEN x=16 THEN '' WHEN x%100=1 THEN '.ts' WHEN x%50=0 THEN '.zip'
             WHEN x%9=0 THEN '.txt' WHEN x%3=0 THEN '.jpg' ELSE '.pdf' END,
           x*14927%10000000,x,'active',0 FROM n;
         INSERT INTO media(file_id,kind) SELECT id,'image' FROM files WHERE ext='.jpg';
         INSERT INTO user_metadata(file_id,rating,favorite,updated_at)
           SELECT id,id%5+1,1,1 FROM files WHERE id%4=0;
         ANALYZE;",
        )
        .unwrap();
    for (group, count, offset, sort) in [
        (FileGroup::Code, 301, 0, "name_asc"),
        (FileGroup::Code, 301, 201, "name_asc"),
        (FileGroup::Archive, 600, 0, "name_asc"),
        (FileGroup::Archive, 600, 500, "name_asc"),
        (FileGroup::Document, 22633, 6000, "size_desc"),
        (FileGroup::Web, 0, 0, "mtime_desc"),
    ] {
        let query = SearchQuery {
            filters: FileFilters {
                file_groups: vec![group],
                ..Default::default()
            },
            q: None,
            root_id: Some(1),
            folder_id: Some(1),
            include_descendants: true,
            kind: None,
            min_rating: None,
            favorite: None,
            tag_ids: vec![],
            sort: sort.to_string(),
            limit: 100,
            offset: Some(offset),
            cursor: None,
        };
        let warmup = db.search_media_page(query.clone()).unwrap();
        assert_eq!(warmup.total_count, Some(count));
        assert_eq!(warmup.items.len(), if count == 0 { 0 } else { 100 });
        let mut samples = Vec::new();
        for _ in 0..11 {
            let start = Instant::now();
            let page = db.search_media_page(query.clone()).unwrap();
            samples.push(start.elapsed());
            assert!(warmup
                .items
                .iter()
                .map(|row| row.id)
                .eq(page.items.iter().map(|row| row.id)));
        }
        samples.sort_unstable();
        println!(
            "{group:?} {sort} offset={offset} count={count} median={:?}",
            samples[5]
        );
    }
}
