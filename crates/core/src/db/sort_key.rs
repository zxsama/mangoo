use std::fmt::Write as _;

/// Compute a lexicographically comparable natural, ASCII case-insensitive sort
/// key for a file or folder name.
///
/// Digits are encoded as `'0'` followed by a 4-digit zero-padded count of
/// significant digits (leading zeros stripped) and the significant digits
/// themselves, so `"2.jpg" < "10.jpg"` and `"a.jpg" < "a1.jpg" < "aa.jpg"`.
/// A NUL byte followed by the exact original name acts as an injective
/// deterministic tie-breaker so distinct names never produce equal keys.
pub(crate) fn natural_sort_key(name: &str) -> String {
    let mut key = String::with_capacity(name.len().saturating_mul(2) + 8);
    let bytes = name.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index].is_ascii_digit() {
            let start = index;
            while index < bytes.len() && bytes[index].is_ascii_digit() {
                index += 1;
            }
            let run = &name[start..index];
            let significant = run.trim_start_matches('0');
            key.push('0');
            let _ = write!(&mut key, "{:04}", significant.len());
            key.push_str(significant);
        } else {
            let start = index;
            while index < bytes.len() && !bytes[index].is_ascii_digit() {
                index += 1;
            }
            for ch in name[start..index].chars() {
                if ch != '\0' {
                    key.push(ch.to_ascii_lowercase());
                }
            }
        }
    }
    key.push('\0');
    key.push_str(name);
    key
}

#[cfg(test)]
mod tests {
    use super::natural_sort_key;

    fn sorted(mut names: Vec<&str>) -> Vec<&str> {
        names.sort_by_key(|name| natural_sort_key(name));
        names
    }

    #[test]
    fn sorts_numbers_naturally_and_handles_leading_zeros() {
        assert_eq!(
            sorted(vec![
                "10.jpg", "2.jpg", "1.jpg", "01.jpg", "0.jpg", "100.jpg"
            ]),
            vec!["0.jpg", "01.jpg", "1.jpg", "2.jpg", "10.jpg", "100.jpg"]
        );
        assert_eq!(
            sorted(vec!["IMG_10.jpg", "IMG_2.jpg", "IMG_1.jpg", "IMG_20.jpg"]),
            vec!["IMG_1.jpg", "IMG_2.jpg", "IMG_10.jpg", "IMG_20.jpg"]
        );
    }

    #[test]
    fn sorts_ascii_case_insensitively_with_deterministic_tiebreaker() {
        assert_eq!(
            sorted(vec!["b.jpg", "A.jpg", "a.jpg", "B.jpg", "Z.jpg", "c.jpg"]),
            vec!["A.jpg", "a.jpg", "B.jpg", "b.jpg", "c.jpg", "Z.jpg"]
        );
    }

    #[test]
    fn orders_punctuation_digits_and_letters_consistently() {
        assert_eq!(
            sorted(vec!["aa.jpg", "a10.jpg", "a2.jpg", "a.jpg", "a-1.jpg"]),
            vec!["a-1.jpg", "a.jpg", "a2.jpg", "a10.jpg", "aa.jpg"]
        );
        assert_eq!(
            sorted(vec!["\u{10000}", "\u{e000}", "中", "same", "a", "A", ""]),
            vec!["", "A", "a", "same", "中", "\u{e000}", "\u{10000}"]
        );
    }

    #[test]
    fn handles_arbitrarily_large_numbers_without_overflow() {
        let a = "item_999999999999999999999999999999.jpg";
        let b = "item_1000000000000000000000000000000.jpg";
        assert!(natural_sort_key(a) < natural_sort_key(b));
    }
}
