//! 对齐手机端 Mihon Vienna 的自然标题排序与篇目序号排序规则。
//!
//! - `compare_title_natural`：1:1 移植 `StringExtensions.kt` 的 `compareToCaseInsensitiveNaturalOrder`
//!   （Latin → CJK/其他 → 数字开头三段分组；忽略标点空格但拆开连字符/波浪号数字区间；支持小数与自然数值）。
//! - `chapter_title_sort_key`：1:1 移植 `ChapterTitleSortRules.kt`（含 #130 全部边界修复：
//!   末尾数字不乘十、罗马数字边界收紧、中文数字/前中后篇/上中下卷/#N/ch.N/vol.N 识别）。

use std::cmp::Ordering;

use pinyin::ToPinyin;

const TITLE_CLASS_LATIN: u8 = 0;
const TITLE_CLASS_OTHER: u8 = 1;
const TITLE_CLASS_DIGIT: u8 = 2;

const DECIMAL_SCALE: u128 = 1_000_000;

#[inline]
fn is_latin_letter(c: char) -> bool {
    c.is_ascii_alphabetic()
        || ('\u{00C0}'..='\u{024F}').contains(&c)
        || ('\u{1E00}'..='\u{1EFF}').contains(&c)
}

#[inline]
fn is_cjk_or_kana_or_hangul(c: char) -> bool {
    ('\u{3400}'..='\u{4DBF}').contains(&c)
        || ('\u{4E00}'..='\u{9FFF}').contains(&c)
        || ('\u{F900}'..='\u{FAFF}').contains(&c)
        || ('\u{3040}'..='\u{30FF}').contains(&c)
        || ('\u{AC00}'..='\u{D7AF}').contains(&c)
}

/// 将 ASCII 数字或全角数字（`'０'..='９'`）统一归一化为 ASCII 数字字符。
#[inline]
fn normalize_decimal_digit(c: char) -> Option<char> {
    if c.is_ascii_digit() {
        Some(c)
    } else if ('\u{FF10}'..='\u{FF19}').contains(&c) {
        char::from_u32(u32::from('0') + (u32::from(c) - 0xFF10))
    } else {
        None
    }
}

#[inline]
fn is_decimal_digit(c: char) -> bool {
    normalize_decimal_digit(c).is_some()
}

fn normalize_fullwidth_digits_str(s: &str) -> String {
    if !s.chars().any(|c| ('\u{FF10}'..='\u{FF19}').contains(&c)) {
        return s.to_string();
    }
    s.chars()
        .map(|c| normalize_decimal_digit(c).unwrap_or(c))
        .collect()
}

fn leading_title_class(s: &str) -> u8 {
    let Some(first) = s.chars().find(|c| c.is_alphanumeric()) else {
        return TITLE_CLASS_OTHER;
    };
    if is_decimal_digit(first) || first.is_numeric() {
        return TITLE_CLASS_DIGIT;
    }
    if is_latin_letter(first) {
        TITLE_CLASS_LATIN
    } else {
        TITLE_CLASS_OTHER
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SortRun {
    is_digit: bool,
    text: String,
}

fn sort_runs(s: &str) -> Vec<SortRun> {
    let chars: Vec<char> = s.chars().collect();
    let mut runs: Vec<SortRun> = Vec::new();
    let mut current = String::new();
    let mut current_is_digit: Option<bool> = None;

    for (idx, &ch) in chars.iter().enumerate() {
        // 小数点：仅当前已在数字 run、未出现过小数点、且前后都是数字（含全角数字）时保留
        if ch == '.'
            && current_is_digit == Some(true)
            && !current.contains('.')
            && idx > 0
            && is_decimal_digit(chars[idx - 1])
            && idx + 1 < chars.len()
            && is_decimal_digit(chars[idx + 1])
        {
            current.push(ch);
            continue;
        }

        if !ch.is_alphanumeric() {
            // 字母/CJK 间忽略标点与空格（"A-B" == "AB"），
            // 但数字遇到连字符/波浪号等非字母数字必须断开（"1-3" -> ["1", "3"]，而非 "13"）。
            if !current.is_empty() && current_is_digit == Some(true) {
                runs.push(SortRun {
                    is_digit: true,
                    text: std::mem::take(&mut current),
                });
                current_is_digit = None;
            }
            continue;
        }

        let norm_digit = normalize_decimal_digit(ch);
        let is_digit = norm_digit.is_some();
        if !current.is_empty() && current_is_digit != Some(is_digit) {
            runs.push(SortRun {
                is_digit: current_is_digit.unwrap_or(false),
                text: std::mem::take(&mut current),
            });
        }
        if let Some(d) = norm_digit {
            current.push(d);
        } else {
            for lc in ch.to_lowercase() {
                current.push(lc);
            }
        }
        current_is_digit = Some(is_digit);
    }

    if !current.is_empty() {
        runs.push(SortRun {
            is_digit: current_is_digit.unwrap_or(false),
            text: current,
        });
    }

    runs
}

fn compare_integer_runs(first: &str, second: &str) -> Ordering {
    let a = first.trim_start_matches('0');
    let b = second.trim_start_matches('0');
    let a = if a.is_empty() { "0" } else { a };
    let b = if b.is_empty() { "0" } else { b };
    a.len().cmp(&b.len()).then_with(|| a.cmp(b))
}

fn compare_numeric_runs(first: &str, second: &str) -> Ordering {
    if first.contains('.') || second.contains('.') {
        let (a_whole, a_frac) = first.split_once('.').unwrap_or((first, ""));
        let (b_whole, b_frac) = second.split_once('.').unwrap_or((second, ""));
        let whole_cmp = compare_integer_runs(a_whole, b_whole);
        if whole_cmp != Ordering::Equal {
            return whole_cmp;
        }
        let a_f = a_frac.trim_end_matches('0');
        let b_f = b_frac.trim_end_matches('0');
        let max_len = a_f.len().max(b_f.len());
        for i in 0..max_len {
            let ca = a_f.as_bytes().get(i).copied().unwrap_or(b'0');
            let cb = b_f.as_bytes().get(i).copied().unwrap_or(b'0');
            if ca != cb {
                return ca.cmp(&cb);
            }
        }
        return Ordering::Equal;
    }
    compare_integer_runs(first, second)
}

/// 比较两个非数字文字段（已在 `sort_runs` 中转小写）：
/// - 拉丁字母排在前面（group 0）
/// - 假名/韩文等非汉字字符居中（group 1）
/// - 汉字按无声调拼音排序，同拼音再按原字符码点决胜（group 2），对齐 Android 中文 Collator(PRIMARY)。
fn compare_text_runs(a: &str, b: &str) -> Ordering {
    let mut a_chars = a.chars();
    let mut b_chars = b.chars();
    loop {
        match (a_chars.next(), b_chars.next()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(ca), Some(cb)) => {
                if ca == cb {
                    continue;
                }
                let ord = compare_text_char(ca, cb);
                if ord != Ordering::Equal {
                    return ord;
                }
            }
        }
    }
}

#[inline]
fn compare_text_char(a: char, b: char) -> Ordering {
    let ga = text_char_group(a);
    let gb = text_char_group(b);
    if ga != gb {
        return ga.cmp(&gb);
    }
    if ga == 2 {
        let pa = a.to_pinyin().map(|p| p.plain()).unwrap_or("");
        let pb = b.to_pinyin().map(|p| p.plain()).unwrap_or("");
        pa.cmp(pb).then_with(|| a.cmp(&b))
    } else {
        a.cmp(&b)
    }
}

#[inline]
fn text_char_group(c: char) -> u8 {
    if is_latin_letter(c) {
        0
    } else if c.to_pinyin().is_some() {
        2
    } else {
        1
    }
}

/// 大小写不敏感的自然标题比较（1:1 对齐手机端 `compareToCaseInsensitiveNaturalOrder`）。
pub fn compare_title_natural(a: &str, b: &str) -> Ordering {
    let class_cmp = leading_title_class(a).cmp(&leading_title_class(b));
    if class_cmp != Ordering::Equal {
        return class_cmp;
    }

    let a_runs = sort_runs(a);
    let b_runs = sort_runs(b);

    let min_len = a_runs.len().min(b_runs.len());
    for i in 0..min_len {
        let ra = &a_runs[i];
        let rb = &b_runs[i];
        if ra.is_digit != rb.is_digit {
            // 非数字排在数字前面（如 "Tale extra" 在 "Tale 2" 之前）
            return if ra.is_digit {
                Ordering::Greater
            } else {
                Ordering::Less
            };
        }
        let cmp = if ra.is_digit {
            compare_numeric_runs(&ra.text, &rb.text)
        } else {
            compare_text_runs(&ra.text, &rb.text)
        };
        if cmp != Ordering::Equal {
            return cmp;
        }
    }

    let a_rem: usize = a_runs[min_len..].iter().map(|r| r.text.chars().count()).sum();
    let b_rem: usize = b_runs[min_len..].iter().map(|r| r.text.chars().count()).sum();
    a_rem.cmp(&b_rem)
}

// ============================================================
// ChapterTitleSortRules（对齐手机端 domain/.../ChapterTitleSortRules.kt）
// ============================================================

#[derive(Debug, Clone)]
struct SequenceMarker {
    start: usize, // byte index
    end: usize,   // byte index (exclusive)
    sort_token: String,
    allow_subtitle_tail: bool,
}

#[inline]
fn is_separator_before(c: char) -> bool {
    c.is_whitespace() || matches!(c, '_' | '-' | '~' | '～' | '—' | '·' | '・')
}

#[inline]
fn is_separator_or_open_bracket(c: char) -> bool {
    is_separator_before(c) || matches!(c, '(' | '（' | '[' | '【')
}

#[inline]
fn is_non_tilde_separator_or_open_bracket(c: char) -> bool {
    c.is_whitespace() || matches!(c, '_' | '-' | '—' | '·' | '・' | '(' | '（' | '[' | '【')
}

#[inline]
fn is_non_tilde_separator_or_close_or_bracket(c: char) -> bool {
    c.is_whitespace()
        || matches!(
            c,
            '_' | '-' | '—' | '·' | '・' | ')' | '）' | '[' | ']' | '【' | '】' | '(' | '（'
        )
}

#[inline]
fn is_separator_or_close_or_bracket(c: char) -> bool {
    is_separator_before(c) || matches!(c, ')' | '）' | '[' | ']' | '【' | '】' | '(' | '（')
}

#[inline]
fn is_matching_bracket_pair(open: char, close: char) -> bool {
    matches!(
        (open, close),
        ('(', ')') | ('（', '）') | ('[', ']') | ('【', '】')
    )
}

fn starts_with_subtitle_tail(tail: &str) -> bool {
    let trimmed = tail.trim_start();
    let Some(first) = trimmed.chars().next() else {
        return false;
    };
    if matches!(first, '～' | '〜' | '~' | '「' | '『') {
        return true;
    }
    matches!(first, '-' | '－' | '—' | '–') && trimmed.len() < tail.len()
}

fn prev_char_before(s: &str, byte_idx: usize) -> Option<char> {
    s[..byte_idx].chars().next_back()
}

fn next_char_at(s: &str, byte_idx: usize) -> Option<char> {
    s[byte_idx..].chars().next()
}

fn marker_is_outside_metadata(title: &str, start: usize, end: usize) -> bool {
    let prefix = &title[..start];
    let mut open_round = 0i32;
    let mut open_full_round = 0i32;
    let mut open_square = 0i32;
    let mut open_corner = 0i32;
    for ch in prefix.chars() {
        match ch {
            '(' => open_round += 1,
            ')' => open_round -= 1,
            '（' => open_full_round += 1,
            '）' => open_full_round -= 1,
            '[' => open_square += 1,
            ']' => open_square -= 1,
            '【' => open_corner += 1,
            '】' => open_corner -= 1,
            _ => {}
        }
    }
    let total_open = open_round + open_full_round + open_square + open_corner;
    if total_open <= 0 {
        return true;
    }
    if total_open != 1 {
        return false;
    }
    // 允许无外层嵌套、且被一对括号紧贴包裹的阶段/话数标签，如 "（前篇）"、"【前篇】"、"[后篇]"、"【上】"
    let prev = prev_char_before(title, start);
    let next = next_char_at(title, end);
    (open_round == 1 && prev == Some('(') && next == Some(')'))
        || (open_full_round == 1 && prev == Some('（') && next == Some('）'))
        || (open_square == 1 && prev == Some('[') && next == Some(']'))
        || (open_corner == 1 && prev == Some('【') && next == Some('】'))
}

fn is_metadata_tail(tail: &str) -> bool {
    let mut chars = tail.chars().peekable();
    // 跳过前导空白/闭合圆括号/标点
    while let Some(&c) = chars.peek() {
        if c.is_whitespace()
            || matches!(
                c,
                ')' | '）'
                    | '_'
                    | '-'
                    | '~'
                    | '～'
                    | '—'
                    | '·'
                    | '・'
                    | '!'
                    | '！'
                    | '?'
                    | '？'
                    | ','
                    | '，'
                    | '.'
                    | '。'
                    | '：'
                    | ':'
                    | ';'
                    | '；'
            )
        {
            chars.next();
        } else {
            break;
        }
    }

    while let Some(&c) = chars.peek() {
        let close = match c {
            '[' => ']',
            '【' => '】',
            '(' => ')',
            '（' => '）',
            _ => return false,
        };
        chars.next();
        let mut closed = false;
        for inner in chars.by_ref() {
            if inner == '\r' || inner == '\n' {
                return false;
            }
            if inner == close {
                closed = true;
                break;
            }
            // 不允许在括号内嵌套同型开括号
            if inner == c {
                return false;
            }
        }
        if !closed {
            return false;
        }
        // 跳过括号后的空白与分隔标点
        while let Some(&sp) = chars.peek() {
            if sp.is_whitespace()
                || matches!(
                    sp,
                    '_' | '-'
                        | '~'
                        | '～'
                        | '—'
                        | '·'
                        | '・'
                        | '!'
                        | '！'
                        | '?'
                        | '？'
                        | ','
                        | '，'
                        | '.'
                        | '。'
                        | '：'
                        | ':'
                        | ';'
                        | '；'
                )
            {
                chars.next();
            } else {
                break;
            }
        }
    }
    true
}

/// 查找末尾连续的括号元数据块 `[...]` / `【...】` / `(...)` / `（...）` 的起始字节位置。
fn find_trailing_metadata_start(title: &str) -> Option<usize> {
    let trimmed_end = title.trim_end();
    if trimmed_end.is_empty() {
        return None;
    }
    let bytes = trimmed_end.as_bytes();
    let mut pos = trimmed_end.len();
    let mut found_any = false;

    while pos > 0 {
        let slice = &trimmed_end[..pos];
        let last = slice.chars().next_back()?;
        let open = match last {
            ']' => '[',
            '】' => '【',
            ')' => '(',
            '）' => '（',
            _ => break,
        };
        let last_len = last.len_utf8();
        let inner_slice = &trimmed_end[..pos - last_len];
        // 向前找到匹配的开括号（期间不能遇到换行或同型闭括号）
        let mut open_pos = None;
        for (bi, ch) in inner_slice.char_indices().rev() {
            if ch == '\r' || ch == '\n' || ch == last {
                break;
            }
            if ch == open {
                open_pos = Some(bi);
                break;
            }
        }
        let Some(op) = open_pos else {
            break;
        };
        found_any = true;
        // 向前吞掉紧邻的空白
        let before = &trimmed_end[..op];
        pos = before.trim_end().len();
        let _ = bytes;
    }

    if found_any {
        Some(pos)
    } else {
        None
    }
}

fn ends_with_roman_word(body: &str) -> bool {
    let mut saw_roman = false;
    for ch in body.chars().rev() {
        if matches!(ch, 'M' | 'D' | 'C' | 'L' | 'X' | 'V' | 'I') {
            saw_roman = true;
        } else if ch.is_ascii_alphabetic() {
            return false;
        } else {
            break;
        }
    }
    saw_roman
}

fn last_alphanumeric_char(s: &str) -> Option<char> {
    s.chars().rev().find(|c| c.is_alphanumeric())
}

/// 在括号外的标题主体中寻找首个明确的副标题起手分隔符字节位置：
/// - 全角波浪号 `～`/`〜`、直角引号 `「`/`『`
/// - 半角波浪号 `~`（前接空白或非数字，避开 `1~7` 范围）
/// - 空白后紧跟破折号/连字符 ` -`/` －`/` —`/` –`（绝不误伤 `CL-orz` 等词内连字符）
fn find_subtitle_delimiter(body: &str) -> Option<usize> {
    let mut open_round = 0i32;
    let mut open_full_round = 0i32;
    let mut open_square = 0i32;
    let mut open_corner = 0i32;
    let mut prev: Option<char> = None;

    for (bi, ch) in body.char_indices() {
        match ch {
            '(' => open_round += 1,
            ')' => open_round -= 1,
            '（' => open_full_round += 1,
            '）' => open_full_round -= 1,
            '[' => open_square += 1,
            ']' => open_square -= 1,
            '【' => open_corner += 1,
            '】' => open_corner -= 1,
            _ => {}
        }
        let in_brackets =
            open_round > 0 || open_full_round > 0 || open_square > 0 || open_corner > 0;
        if !in_brackets && bi > 0 {
            if matches!(ch, '～' | '〜' | '「' | '『') {
                return Some(bi);
            }
            if ch == '~' && prev.is_some_and(|p| p.is_whitespace() || !p.is_ascii_digit()) {
                return Some(bi);
            }
            if matches!(ch, '-' | '－' | '—' | '–') && prev.is_some_and(char::is_whitespace) {
                return Some(bi);
            }
        }
        prev = Some(ch);
    }
    None
}

/// 为无编号但带副标题的标题主体在首个副标题分隔符前插入虚拟序号 `0.5`，
/// 保证排序阶：`纯本篇 (0) < 无编号带副标题首部 (0.5) < 第 1 部 (1) < 第 2 部 (2) < ...`。
fn insert_subtitle_zero_half(raw_body: &str) -> String {
    let Some(sub_idx) = find_subtitle_delimiter(raw_body) else {
        return raw_body.to_string();
    };
    let head = raw_body[..sub_idx].trim_end();
    let last_alnum = last_alphanumeric_char(head);
    if !head.is_empty()
        && last_alnum.is_some_and(|c| !is_decimal_digit(c))
        && !ends_with_roman_word(head)
    {
        format!("{head} 0.5 {}", &raw_body[sub_idx..])
    } else {
        raw_body.to_string()
    }
}

fn unnumbered_title_key(title: &str) -> String {
    let suffix_start = find_trailing_metadata_start(title).filter(|&pos| pos > 0);
    let body_end = suffix_start.unwrap_or(title.len());
    let raw_body = &title[..body_end];
    let tail = &title[body_end..];

    let body = insert_subtitle_zero_half(raw_body);

    if !tail.is_empty() {
        let body_trimmed = body.trim_end();
        if !body_trimmed.is_empty()
            && !body_trimmed
                .chars()
                .next_back()
                .is_some_and(is_decimal_digit)
            && !ends_with_roman_word(body_trimmed)
        {
            return format!("{body_trimmed}0{tail}");
        }
    }

    format!("{body}{tail}")
}

fn parse_chinese_number(s: &str) -> Option<u128> {
    if s.is_empty() {
        return None;
    }
    let digit_val = |c: char| -> Option<u128> {
        match c {
            '零' | '〇' => Some(0),
            '一' => Some(1),
            '二' | '两' => Some(2),
            '三' => Some(3),
            '四' => Some(4),
            '五' => Some(5),
            '六' => Some(6),
            '七' => Some(7),
            '八' => Some(8),
            '九' => Some(9),
            _ => None,
        }
    };
    let unit_val = |c: char| -> Option<u128> {
        match c {
            '十' => Some(10),
            '百' => Some(100),
            '千' => Some(1000),
            '万' => Some(10_000),
            _ => None,
        }
    };
    if !s.chars().any(|c| unit_val(c).is_some()) {
        let mut num = 0u128;
        for c in s.chars() {
            num = num.checked_mul(10)?.checked_add(digit_val(c)?)?;
        }
        return Some(num);
    }
    let mut section = 0u128;
    let mut total = 0u128;
    let mut digit: Option<u128> = None;
    for c in s.chars() {
        if let Some(d) = digit_val(c) {
            digit = Some(d);
            continue;
        }
        let unit = unit_val(c)?;
        if unit == 10_000 {
            section = section.checked_add(digit.unwrap_or(0))?;
            total = total.checked_add(section.checked_mul(unit)?)?;
            section = 0;
        } else {
            section = section.checked_add(digit.unwrap_or(1).checked_mul(unit)?)?;
        }
        digit = None;
    }
    total.checked_add(section)?.checked_add(digit.unwrap_or(0))
}

fn parse_decimal_order(s: &str) -> Option<u128> {
    let (whole_s, frac_s) = s.split_once('.').unwrap_or((s, ""));
    let whole: u128 = whole_s.parse().ok()?;
    let mut frac_buf = String::with_capacity(6);
    for c in frac_s.chars().take(6) {
        if !c.is_ascii_digit() {
            return None;
        }
        frac_buf.push(c);
    }
    while frac_buf.len() < 6 {
        frac_buf.push('0');
    }
    let frac: u128 = frac_buf.parse().ok()?;
    whole.checked_mul(DECIMAL_SCALE)?.checked_add(frac)
}

fn parse_roman(s: &str) -> Option<u32> {
    if s.is_empty() {
        return None;
    }
    let val = |c: char| -> Option<u32> {
        match c {
            'I' => Some(1),
            'V' => Some(5),
            'X' => Some(10),
            'L' => Some(50),
            'C' => Some(100),
            'D' => Some(500),
            'M' => Some(1000),
            _ => None,
        }
    };
    let chars: Vec<char> = s.chars().collect();
    let mut total = 0i32;
    for i in 0..chars.len() {
        let cur = val(chars[i])? as i32;
        let next = chars.get(i + 1).and_then(|&c| val(c)).unwrap_or(0) as i32;
        if cur < next {
            total -= cur;
        } else {
            total += cur;
        }
    }
    if !(1..=3999).contains(&total) {
        return None;
    }
    // 校验是否为规范罗马数字写法
    let canonical = to_roman(total as u32);
    (canonical == s).then_some(total as u32)
}

fn to_roman(mut n: u32) -> String {
    const TABLE: &[(u32, &str)] = &[
        (1000, "M"),
        (900, "CM"),
        (500, "D"),
        (400, "CD"),
        (100, "C"),
        (90, "XC"),
        (50, "L"),
        (40, "XL"),
        (10, "X"),
        (9, "IX"),
        (5, "V"),
        (4, "IV"),
        (1, "I"),
    ];
    let mut out = String::new();
    for &(v, tok) in TABLE {
        while n >= v {
            out.push_str(tok);
            n -= v;
        }
    }
    out
}

fn scan_decimal_at(s: &str, start: usize) -> Option<(&str, usize)> {
    let rest = &s[start..];
    let mut len = 0;
    let mut saw_digit = false;
    for (bi, ch) in rest.char_indices() {
        if ch.is_ascii_digit() {
            saw_digit = true;
            len = bi + ch.len_utf8();
        } else {
            break;
        }
    }
    if !saw_digit {
        return None;
    }
    if rest[len..].starts_with('.') {
        let after_dot = &rest[len + 1..];
        let mut frac_len = 0;
        for (bi, ch) in after_dot.char_indices() {
            if ch.is_ascii_digit() {
                frac_len = bi + ch.len_utf8();
            } else {
                break;
            }
        }
        if frac_len > 0 {
            len += 1 + frac_len;
        }
    }
    Some((&rest[..len], start + len))
}

fn collect_markers(title: &str) -> Vec<SequenceMarker> {
    let mut found: Vec<SequenceMarker> = Vec::new();
    let indices: Vec<(usize, char)> = title.char_indices().collect();

    // 1) 第N话/話/章/回/集/部/卷/册（支持阿拉伯数字与中文数字）
    for &(bi, ch) in &indices {
        if ch != '第' {
            continue;
        }
        let mut p = bi + ch.len_utf8();
        while let Some(c) = next_char_at(title, p) {
            if c.is_whitespace() {
                p += c.len_utf8();
            } else {
                break;
            }
        }
        let num_start = p;
        let is_ascii_num = next_char_at(title, p).is_some_and(|c| c.is_ascii_digit());
        if is_ascii_num {
            while let Some(c) = next_char_at(title, p) {
                if c.is_ascii_digit() {
                    p += c.len_utf8();
                } else {
                    break;
                }
            }
        } else {
            while let Some(c) = next_char_at(title, p) {
                if "零〇一二两三四五六七八九十百千万".contains(c) {
                    p += c.len_utf8();
                } else {
                    break;
                }
            }
        }
        let num_str = &title[num_start..p];
        if num_str.is_empty() {
            continue;
        }
        while let Some(c) = next_char_at(title, p) {
            if c.is_whitespace() {
                p += c.len_utf8();
            } else {
                break;
            }
        }
        let Some(counter) = next_char_at(title, p) else {
            continue;
        };
        if !"话話章回集部卷巻册冊".contains(counter) {
            continue;
        }
        let end = p + counter.len_utf8();
        let order = if is_ascii_num {
            num_str.parse::<u128>().ok()
        } else {
            parse_chinese_number(num_str)
        };
        if let Some(ord) = order {
            let norm_counter = match counter {
                '話' => '话',
                '巻' => '卷',
                '冊' => '册',
                other => other,
            };
            found.push(SequenceMarker {
                start: bi,
                end,
                sort_token: format!("第{ord}{norm_counter}"),
                allow_subtitle_tail: false,
            });
        }
    }

    // 2) ch/chapter/vol/volume/part + 数字
    for &(bi, _) in &indices {
        if let Some(prev) = prev_char_before(title, bi) {
            if !is_separator_before(prev) {
                continue;
            }
        }
        let rest = &title[bi..];
        let rest_lower = rest.to_ascii_lowercase();
        let matched_prefix = [
            ("chapter", "chapter"),
            ("volume", "volume"),
            ("part", "part"),
            ("vol", "volume"),
            ("ch", "chapter"),
        ]
        .iter()
        .find_map(|&(kw, fam)| {
            if rest_lower.starts_with(kw) {
                Some((kw.len(), fam))
            } else {
                None
            }
        });
        let Some((kw_len, family)) = matched_prefix else {
            continue;
        };
        let mut p = bi + kw_len;
        if title[p..].starts_with('.') {
            p += 1;
        }
        // kw 后若紧接字母则不是词边界（如 "char"）
        if next_char_at(title, p).is_some_and(|c| c.is_ascii_alphabetic()) {
            continue;
        }
        while let Some(c) = next_char_at(title, p) {
            if c.is_whitespace() {
                p += c.len_utf8();
            } else {
                break;
            }
        }
        if let Some((num_s, end)) = scan_decimal_at(title, p) {
            if let Some(ord) = parse_decimal_order(num_s) {
                found.push(SequenceMarker {
                    start: bi,
                    end,
                    sort_token: format!("{family}{ord}"),
                    allow_subtitle_tail: false,
                });
            }
        }
    }

    // 3) #N
    for &(bi, ch) in &indices {
        if ch != '#' {
            continue;
        }
        if let Some(prev) = prev_char_before(title, bi) {
            if !is_separator_before(prev) {
                continue;
            }
        }
        let mut p = bi + 1;
        while let Some(c) = next_char_at(title, p) {
            if c.is_whitespace() {
                p += c.len_utf8();
            } else {
                break;
            }
        }
        if let Some((num_s, end)) = scan_decimal_at(title, p) {
            if let Some(ord) = parse_decimal_order(num_s) {
                found.push(SequenceMarker {
                    start: bi,
                    end,
                    sort_token: format!("number{ord}"),
                    allow_subtitle_tail: false,
                });
            }
        }
    }

    // 4) 序章/序篇/序幕/序編/序编 + 前中后篇/上中下卷/上中下册 等多字阶段词（允许后接副标题）
    const PHASE_WORDS: &[(&str, u8)] = &[
        ("序章", 0),
        ("序篇", 0),
        ("序幕", 0),
        ("序編", 0),
        ("序编", 0),
        ("前篇", 1),
        ("前編", 1),
        ("前编", 1),
        ("上篇", 1),
        ("上卷", 1),
        ("上巻", 1),
        ("上册", 1),
        ("上冊", 1),
        ("前卷", 1),
        ("前巻", 1),
        ("中篇", 2),
        ("中編", 2),
        ("中编", 2),
        ("中卷", 2),
        ("中巻", 2),
        ("中册", 2),
        ("中冊", 2),
        ("后篇", 3),
        ("後篇", 3),
        ("後編", 3),
        ("后编", 3),
        ("下篇", 3),
        ("下卷", 3),
        ("下巻", 3),
        ("下册", 3),
        ("下冊", 3),
        ("后卷", 3),
        ("後卷", 3),
        ("後巻", 3),
    ];
    for &(bi, _) in &indices {
        let rest = &title[bi..];
        for &(word, ord) in PHASE_WORDS {
            if rest.starts_with(word) {
                found.push(SequenceMarker {
                    start: bi,
                    end: bi + word.len(),
                    sort_token: format!("sequence{ord}"),
                    allow_subtitle_tail: true,
                });
                break;
            }
        }
    }

    // 5) 独立单字 上/中/下
    for &(bi, ch) in &indices {
        let ord = match ch {
            '上' => 1,
            '中' => 2,
            '下' => 3,
            _ => continue,
        };
        if let Some(prev) = prev_char_before(title, bi) {
            if !is_separator_or_open_bracket(prev) {
                continue;
            }
        }
        let end = bi + ch.len_utf8();
        if let Some(next) = next_char_at(title, end) {
            if !is_separator_or_close_or_bracket(next) {
                continue;
            }
        }
        found.push(SequenceMarker {
            start: bi,
            end,
            sort_token: format!("sequence{ord}"),
            allow_subtitle_tail: false,
        });
    }

    // 5b) 独立单字 序/破/急（仅允许出现在非波浪号分隔符或开括号之后，避免误伤句首普通词与 ～序～ 副标题）
    for &(bi, ch) in &indices {
        let ord = match ch {
            '序' => 0,
            '破' => 2,
            '急' => 3,
            _ => continue,
        };
        if !prev_char_before(title, bi).is_some_and(is_non_tilde_separator_or_open_bracket) {
            continue;
        }
        let end = bi + ch.len_utf8();
        if let Some(next) = next_char_at(title, end) {
            if !is_non_tilde_separator_or_close_or_bracket(next) {
                continue;
            }
        }
        found.push(SequenceMarker {
            start: bi,
            end,
            sort_token: format!("sequence{ord}"),
            allow_subtitle_tail: false,
        });
    }

    // 5c) 独立单字中文大写数字 壹/贰/貳/叁/參/肆/伍/陆/陸/柒/捌/玖/拾（仅允许出现在非波浪号分隔符或开括号之后）
    for &(bi, ch) in &indices {
        let ord = match ch {
            '壹' => 1,
            '贰' | '貳' => 2,
            '叁' | '參' => 3,
            '肆' => 4,
            '伍' => 5,
            '陆' | '陸' => 6,
            '柒' => 7,
            '捌' => 8,
            '玖' => 9,
            '拾' => 10,
            _ => continue,
        };
        if !prev_char_before(title, bi).is_some_and(is_non_tilde_separator_or_open_bracket) {
            continue;
        }
        let end = bi + ch.len_utf8();
        if let Some(next) = next_char_at(title, end) {
            if !is_non_tilde_separator_or_close_or_bracket(next) {
                continue;
            }
        }
        found.push(SequenceMarker {
            start: bi,
            end,
            sort_token: ord.to_string(),
            allow_subtitle_tail: false,
        });
    }

    // 6) 罗马数字（严格边界，绝不把行首如 "CL-orz" 误判为罗马数字）
    for &(bi, ch) in &indices {
        if !matches!(ch, 'X' | 'V' | 'I') {
            continue;
        }
        let prev = prev_char_before(title, bi);
        let after_sep = prev.is_some_and(is_separator_before);
        let after_cjk = prev.is_some_and(is_cjk_or_kana_or_hangul);
        if !after_sep && !after_cjk {
            continue;
        }
        let mut end = bi;
        while let Some(c) = next_char_at(title, end) {
            if matches!(c, 'X' | 'V' | 'I') {
                end += c.len_utf8();
            } else {
                break;
            }
        }
        let token = &title[bi..end];
        // 后面必须是末尾、空白、括号或分隔符（不能后接其他字母/数字）
        if let Some(next) = next_char_at(title, end) {
            if !(is_separator_before(next) || matches!(next, '(' | '（' | '[' | '【')) {
                continue;
            }
        }
        if let Some(ord) = parse_roman(token) {
            // CJK 直连仅允许 1..=12（对齐正则 XII..I）；分隔符后允许 1..=39（X{0,3}(IX|IV|V?I{0,3})）
            let max_allowed = if after_sep { 39 } else { 12 };
            if ord <= max_allowed {
                found.push(SequenceMarker {
                    start: bi,
                    end,
                    sort_token: ord.to_string(),
                    allow_subtitle_tail: false,
                });
            }
        }
    }

    // 过滤括号外 + 按 range 去重
    let mut valid: Vec<SequenceMarker> = Vec::new();
    for m in found {
        if !marker_is_outside_metadata(title, m.start, m.end) {
            continue;
        }
        if valid.iter().any(|x| x.start == m.start && x.end == m.end) {
            continue;
        }
        valid.push(m);
    }
    valid
}

/// 生成对齐手机端 `ChapterTitleSortRules.sortKey` 的篇目排序键。
pub fn chapter_title_sort_key(title: &str) -> String {
    let normalized = normalize_fullwidth_digits_str(title);
    let title = normalized.as_str();
    let candidates = collect_markers(title);
    if candidates.len() != 1 {
        return unnumbered_title_key(title);
    }
    let marker = &candidates[0];
    let mut prefix = &title[..marker.start];
    let mut tail = &title[marker.end..];
    if let (Some(open), Some(close)) = (prefix.chars().next_back(), tail.chars().next()) {
        if is_matching_bracket_pair(open, close) {
            prefix = &prefix[..prefix.len() - open.len_utf8()];
            tail = &tail[close.len_utf8()..];
        }
    }
    if is_metadata_tail(tail) {
        let normalized_prefix = insert_subtitle_zero_half(prefix);
        return format!("{normalized_prefix}{}", marker.sort_token);
    }
    if marker.allow_subtitle_tail && starts_with_subtitle_tail(tail) {
        let normalized_prefix = insert_subtitle_zero_half(prefix);
        return format!("{normalized_prefix}{}{tail}", marker.sort_token);
    }
    unnumbered_title_key(title)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn oouso_vs_ouma_tokiichi_follows_mobile_natural_order() {
        assert_eq!(
            compare_title_natural("Oouso", "Ouma Tokiichi"),
            Ordering::Less
        );
        // 倒序反转时 Ouma Tokiichi 在 Oouso 前面
        assert_eq!(
            compare_title_natural("Oouso", "Ouma Tokiichi").reverse(),
            Ordering::Greater
        );
    }

    #[test]
    fn leading_classes_latin_then_cjk_then_digits() {
        let mut items = vec!["86", "3月", "中文标题", "Alpha", "beta"];
        items.sort_by(|a, b| compare_title_natural(a, b));
        assert_eq!(items, vec!["Alpha", "beta", "中文标题", "3月", "86"]);
    }

    #[test]
    fn hyphen_ranges_do_not_glue_digits() {
        let mut items = vec!["Series 1-10", "Series 1-3", "Series 2", "Series 1~7"];
        items.sort_by(|a, b| compare_title_natural(a, b));
        assert_eq!(
            items,
            vec!["Series 1-3", "Series 1~7", "Series 1-10", "Series 2"]
        );
    }

    #[test]
    fn chinese_titles_sort_by_pinyin_after_latin_and_before_digits() {
        // Unicode 码点上：中(4E2D) < 白(767D) < 阿(963F)；按拼音应为 阿(a) < 白(bai) < 中(zhong)
        let mut items = vec!["999 作品", "中篇合集", "阿猫", "白狐", "Beta", "Alpha"];
        items.sort_by(|a, b| compare_title_natural(a, b));
        assert_eq!(
            items,
            vec!["Alpha", "Beta", "阿猫", "白狐", "中篇合集", "999 作品"]
        );
    }

    #[test]
    fn chapter_title_sort_rules_match_mobile_regression_cases() {
        // #130：末尾数字不再乘十
        let mut a = vec!["小女孩 14 [无修]", "小女孩 7 [无修]"];
        a.sort_by(|x, y| {
            compare_title_natural(&chapter_title_sort_key(x), &chapter_title_sort_key(y))
        });
        assert_eq!(a, vec!["小女孩 7 [无修]", "小女孩 14 [无修]"]);

        // #130：CL-orz 不误判 CL 为罗马数字 150，04 排在 6.0 前面
        let mut b = vec!["CL-orz 6.0 (圣诞之吻)", "CL-orz 04 (圣诞之吻)"];
        b.sort_by(|x, y| {
            compare_title_natural(&chapter_title_sort_key(x), &chapter_title_sort_key(y))
        });
        assert_eq!(b, vec!["CL-orz 04 (圣诞之吻)", "CL-orz 6.0 (圣诞之吻)"]);

        // 中文第N话 + 前中后篇
        let mut c = vec!["物语（后篇）", "物语（前篇）", "物语（中篇）"];
        c.sort_by(|x, y| {
            compare_title_natural(&chapter_title_sort_key(x), &chapter_title_sort_key(y))
        });
        assert_eq!(c, vec!["物语（前篇）", "物语（中篇）", "物语（后篇）"]);

        let mut d = vec!["日常 第十话", "日常 第二话", "日常 第一话"];
        d.sort_by(|x, y| {
            compare_title_natural(&chapter_title_sort_key(x), &chapter_title_sort_key(y))
        });
        assert_eq!(d, vec!["日常 第一话", "日常 第二话", "日常 第十话"]);

        // 罗马数字与阿拉伯数字同序
        let mut e = vec!["秘密花园12", "秘密花园X", "秘密花园II"];
        e.sort_by(|x, y| {
            compare_title_natural(&chapter_title_sort_key(x), &chapter_title_sort_key(y))
        });
        assert_eq!(e, vec!["秘密花园II", "秘密花园X", "秘密花园12"]);
    }

    #[test]
    fn subtitle_series_places_unnumbered_first_before_numbered_sequels() {
        let sort_titles = |items: &mut Vec<&str>| {
            items.sort_by(|x, y| {
                compare_title_natural(&chapter_title_sort_key(x), &chapter_title_sort_key(y))
                    .then_with(|| compare_title_natural(x, y))
            });
        };

        // 真实案例：《魔王城的魅魔》三部曲
        let mut succubus = vec![
            "魔王城的魅魔 2 ～VS.圣骑士～ [无修]",
            "魔王城的魅魔 3 ～VS.恩恩爱爱催眠术师～",
            "魔王城的魅魔 ～VS.淫纹术师～ [无修]",
        ];
        sort_titles(&mut succubus);
        assert_eq!(
            succubus,
            vec![
                "魔王城的魅魔 ～VS.淫纹术师～ [无修]",
                "魔王城的魅魔 2 ～VS.圣骑士～ [无修]",
                "魔王城的魅魔 3 ～VS.恩恩爱爱催眠术师～",
            ]
        );

        // 纯本篇 (0) < 无编号副标题 (0.5) < 续集 (2, 3)
        let mut tiny = vec![
            "Tiny Evil 2 [无修]",
            "Tiny Evil - 天然抖S雌小鬼",
            "Tiny Evil [无修]",
            "Tiny Evil 3 [无修]",
        ];
        sort_titles(&mut tiny);
        assert_eq!(
            tiny,
            vec![
                "Tiny Evil [无修]",
                "Tiny Evil - 天然抖S雌小鬼",
                "Tiny Evil 2 [无修]",
                "Tiny Evil 3 [无修]",
            ]
        );

        // 纯本篇 + 多篇副标题不倒挂（副标题按中文拼音序：婚纱 hun < 体操服 ti）
        let mut illya = vec![
            "笼中的伊莉雅酱 ～体操服～ (魔法少女☆伊莉雅)",
            "笼中的伊莉雅酱 (魔法少女☆伊莉雅)",
            "笼中的伊莉雅酱 ～婚纱～ (魔法少女☆伊莉雅)",
        ];
        sort_titles(&mut illya);
        assert_eq!(
            illya,
            vec![
                "笼中的伊莉雅酱 (魔法少女☆伊莉雅)",
                "笼中的伊莉雅酱 ～婚纱～ (魔法少女☆伊莉雅)",
                "笼中的伊莉雅酱 ～体操服～ (魔法少女☆伊莉雅)",
            ]
        );

        // 破折号与直角引号副标题 + 词内连字符不误伤 + 标点前数字不误插 0.5
        let mut dash = vec![
            "浊音 2 (五等分的新娘)",
            "浊音 -咒术催眠- (咒术回战)",
            "浊音 4 (偶像大师)",
        ];
        sort_titles(&mut dash);
        assert_eq!(
            dash,
            vec![
                "浊音 -咒术催眠- (咒术回战)",
                "浊音 2 (五等分的新娘)",
                "浊音 4 (偶像大师)",
            ]
        );

        assert_eq!(
            chapter_title_sort_key("括号21！～From Remilia～"),
            "括号21！～From Remilia～0".trim_end_matches('0')
        );
    }

    #[test]
    fn fullwidth_digits_sort_numerically_and_match_sequence_markers() {
        let mut raw = vec!["第１０话", "第２话", "第1话", "第３话"];
        raw.sort_by(|x, y| {
            compare_title_natural(&chapter_title_sort_key(x), &chapter_title_sort_key(y))
        });
        assert_eq!(raw, vec!["第1话", "第２话", "第３话", "第１０话"]);

        let mut bare = vec!["１０话", "２话", "1话"];
        bare.sort_by(|x, y| compare_title_natural(x, y));
        assert_eq!(bare, vec!["1话", "２话", "１０话"]);

        // 全角数字紧接副标题分隔符时不应误插 0.5
        assert_eq!(chapter_title_sort_key("魔法１～序～"), "魔法1～序～");
    }

    #[test]
    fn bracketed_phase_subtitle_prologue_and_formal_chinese_numerals() {
        let sort_titles = |items: &mut Vec<&str>| {
            items.sort_by(|x, y| {
                compare_title_natural(&chapter_title_sort_key(x), &chapter_title_sort_key(y))
                    .then_with(|| compare_title_natural(x, y))
            });
        };

        // 1) 【前篇】/【后篇】与 [上]/[中]/[下]
        let mut corner = vec![
            "对风野灯织做坏事的故事【后篇】 (偶像大师 闪耀色彩)",
            "对风野灯织做坏事的故事【前篇】 (偶像大师 闪耀色彩)",
        ];
        sort_titles(&mut corner);
        assert_eq!(
            corner,
            vec![
                "对风野灯织做坏事的故事【前篇】 (偶像大师 闪耀色彩)",
                "对风野灯织做坏事的故事【后篇】 (偶像大师 闪耀色彩)",
            ]
        );

        let mut jp_corner = vec!["物語【後編】 [中国翻訳]", "物語【前編】 [中国翻訳]"];
        sort_titles(&mut jp_corner);
        assert_eq!(
            jp_corner,
            vec!["物語【前編】 [中国翻訳]", "物語【後編】 [中国翻訳]"]
        );

        let mut sq = vec!["作品[下]", "作品[上]", "作品[中]"];
        sort_titles(&mut sq);
        assert_eq!(sq, vec!["作品[上]", "作品[中]", "作品[下]"]);

        // 合集不误判
        assert_eq!(
            chapter_title_sort_key("对胡桃做坏事的故事【前篇+后篇】 [1-2话] (原神)"),
            "对胡桃做坏事的故事0【前篇+后篇】 [1-2话] (原神)"
        );
        assert_eq!(
            chapter_title_sort_key("对后藤一里做坏事的故事【前篇】+【后篇】 (孤独摇滚！)"),
            "对后藤一里做坏事的故事【前篇】+0【后篇】 (孤独摇滚！)"
        );

        // 2) 阶段词后接副标题
        let mut phase_sub = vec![
            "千鹤开发日记 后篇 ～堕落的前纯情优等生～ [无修]",
            "千鹤开发日记 前篇 ～为了单恋的老师～ [无修]",
            "千鹤开发日记 ~兔女郎调教篇~",
        ];
        sort_titles(&mut phase_sub);
        assert_eq!(
            phase_sub,
            vec![
                "千鹤开发日记 ~兔女郎调教篇~",
                "千鹤开发日记 前篇 ～为了单恋的老师～ [无修]",
                "千鹤开发日记 后篇 ～堕落的前纯情优等生～ [无修]",
            ]
        );

        // 3) 序章 < 前篇 < 后篇
        let mut prologue = vec![
            "玻璃的残缺 -前篇- (COMIC 快乐天 2024年12月号) [无修]",
            "玻璃的残缺 -后篇- (COMIC 快乐天 2024年12月号) [无修]",
            "玻璃的残缺 -序章- (COMIC 快乐天 2024年11月号) [无修]",
        ];
        sort_titles(&mut prologue);
        assert_eq!(
            prologue,
            vec![
                "玻璃的残缺 -序章- (COMIC 快乐天 2024年11月号) [无修]",
                "玻璃的残缺 -前篇- (COMIC 快乐天 2024年12月号) [无修]",
                "玻璃的残缺 -后篇- (COMIC 快乐天 2024年12月号) [无修]",
            ]
        );

        // 4) 序/破/急 与 中文大写数字 壹/贰/叁
        let mut johakyu = vec![
            "CITY no.109 爱丽丝篇·破",
            "CITY no.109 爱丽丝篇·急",
            "CITY no.109 爱丽丝篇·序",
        ];
        sort_titles(&mut johakyu);
        assert_eq!(
            johakyu,
            vec![
                "CITY no.109 爱丽丝篇·序",
                "CITY no.109 爱丽丝篇·破",
                "CITY no.109 爱丽丝篇·急",
            ]
        );

        let mut formal = vec![
            "CITY no.109 双子篇·贰",
            "CITY no.109 双子篇·壹",
            "CITY no.109 双子篇·叁",
        ];
        sort_titles(&mut formal);
        assert_eq!(
            formal,
            vec![
                "CITY no.109 双子篇·壹",
                "CITY no.109 双子篇·贰",
                "CITY no.109 双子篇·叁",
            ]
        );

        let mut nagato = vec![
            "消失长门的幸福 贰 (凉宫春日的忧郁)",
            "消失长门的幸福 壹 (凉宫春日的忧郁)",
        ];
        sort_titles(&mut nagato);
        assert_eq!(
            nagato,
            vec![
                "消失长门的幸福 壹 (凉宫春日的忧郁)",
                "消失长门的幸福 贰 (凉宫春日的忧郁)",
            ]
        );
    }
}
