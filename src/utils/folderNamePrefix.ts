const ARCHIVE_EXT_RE = /\.(cbz|cbr|cb7|cbt|zip|rar|7z|tar|pdf|epub)$/i;
const TRAILING_VOLUME_PATTERNS: RegExp[] = [
  /[\s\u3000\-_~～—–·・:：]+$/u,
  /(?:第\s*\d+\s*[话話卷册冊回集部篇]|[（(\[【]\s*\d+\s*[）)\]】])$/u,
  /(?:\b(?:vol\.?|volume|ch\.?|chapter|ep\.?|episode|part|pt\.?|no\.?)\s*\d+|#\s*\d+)$/i,
  /(?:[\s\u3000\-_~～—–·・]+(?:[上中下前後]\s*篇?|\d{1,3}))$/u,
];
const ILLEGAL_FILENAME_CHARS_RE = /[<>:"/\\|?*\u0000-\u001f]+/g;

export function sanitizeFolderName(raw: string): string {
  return raw
    .replace(ILLEGAL_FILENAME_CHARS_RE, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "");
}

export function stripVolumeSuffix(raw: string): string {
  let cur = raw.trim().replace(ARCHIVE_EXT_RE, "").trim();
  for (let i = 0; i < 6; i++) {
    let next = cur;
    for (const re of TRAILING_VOLUME_PATTERNS) {
      next = next.replace(re, "").trim();
    }
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

/**
 * 为「两张或多张单篇叠放新建合集」生成默认目录名：
 * 先剥离尾部话数/卷号后取最长公共前缀；前缀不足 2 字符时回退目标卡片清理后的标题。
 */
export function suggestFolderName(
  titles: string[],
  fallbackTitle?: string,
): string {
  const cleaned = titles.map(stripVolumeSuffix).filter((s) => s.length > 0);
  if (cleaned.length >= 2) {
    let prefix = cleaned[0];
    for (let i = 1; i < cleaned.length; i++) {
      const other = cleaned[i];
      let j = 0;
      const maxLen = Math.min(prefix.length, other.length);
      while (j < maxLen && prefix[j] === other[j]) {
        j += 1;
      }
      prefix = prefix.slice(0, j);
      if (!prefix) break;
    }
    const trimmedPrefix = sanitizeFolderName(
      prefix.replace(/[\s\u3000\-_~～—–·・:：(\[（【《「『〈]+$/u, ""),
    );
    if (trimmedPrefix.length >= 2) {
      return trimmedPrefix;
    }
  }
  const fallback = sanitizeFolderName(
    stripVolumeSuffix(fallbackTitle ?? titles[0] ?? ""),
  );
  return fallback.length > 0 ? fallback : "新建合集";
}
