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

    pub(super) fn append_predicates(
        &self,
        predicates: &mut Vec<String>,
        parameters: &mut Vec<Value>,
    ) {
        if !self.file_groups.is_empty() {
            predicates.push(self.group_predicate(parameters));
        }
        if !self.extensions.is_empty() {
            predicates.push(matches_any(EXT, &self.extensions, parameters));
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
        if self.untagged {
            predicates.push("NOT EXISTS (SELECT 1 FROM file_tags WHERE file_id = files.id)".into());
        }
        if self.unrated {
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
