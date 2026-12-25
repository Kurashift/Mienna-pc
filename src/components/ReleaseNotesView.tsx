import { Fragment, useMemo, type ReactNode } from "react";
import { openExternalUrl } from "../api/client";

const WEB_ONLY_HEADING_RE =
  /^\s*#{1,3}\s*(发布附件|下载哪个包|下载说明|本版未验证|升级与降级)\s*$/;
const HR_RE = /^\s*([-*_])\1{2,}\s*$/;

/**
 * 裁剪 GitHub Release 正文中仅供网页端阅读的段落（发布附件、ABI 下载表等），
 * 与手机端 Mihon Vienna 的 trimReleaseNotesForInApp 保持一致。
 */
export function trimReleaseNotesForInApp(raw: string): string {
  if (!raw || !raw.trim()) return "";
  const lines = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
  const cutIndex = lines.findIndex((line) => WEB_ONLY_HEADING_RE.test(line));
  const kept = cutIndex === -1 ? lines : lines.slice(0, cutIndex);

  let end = kept.length;
  while (end > 0) {
    const line = kept[end - 1];
    if (!line.trim() || HR_RE.test(line)) {
      end--;
    } else {
      break;
    }
  }
  return kept.slice(0, end).join("\n").trim();
}

/**
 * 为右下角轻量浮卡提取干净的纯文本预览（剥离 Markdown 符号与空标题）。
 */
export function extractReleasePreview(raw: string): string {
  const trimmed = trimReleaseNotesForInApp(raw);
  if (!trimmed) return "";
  const lines = trimmed
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !HR_RE.test(line) && !/^#{1,3}\s+/.test(line))
    .map((line) =>
      line
        .replace(/^>\s?/, "")
        .replace(/^[-*+]\s+/, "• ")
        .replace(/\*\*(.+?)\*\*/g, "$1")
        .replace(/`([^`]+)`/g, "$1")
        .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, "$1"),
    );
  return lines.join("\n").trim();
}

function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const tokenRe =
    /(\*\*([^*]+)\*\*|`([^`]+)`|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<)]+))/g;

  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    if (match[2] !== undefined) {
      nodes.push(
        <strong key={key++} className="font-medium text-on-surface">
          {match[2]}
        </strong>,
      );
    } else if (match[3] !== undefined) {
      nodes.push(
        <code
          key={key++}
          className="rounded bg-surface-container-highest/80 px-1 py-0.5 font-mono text-[11px] text-on-surface"
        >
          {match[3]}
        </code>,
      );
    } else if (match[4] !== undefined && match[5] !== undefined) {
      const url = match[5];
      nodes.push(
        <button
          key={key++}
          type="button"
          onClick={() => void openExternalUrl(url)}
          className="cursor-pointer text-primary underline decoration-primary/40 underline-offset-2 transition-colors hover:decoration-primary"
        >
          {match[4]}
        </button>,
      );
    } else if (match[6] !== undefined) {
      const url = match[6];
      nodes.push(
        <button
          key={key++}
          type="button"
          onClick={() => void openExternalUrl(url)}
          className="cursor-pointer break-all text-primary underline decoration-primary/40 underline-offset-2 transition-colors hover:decoration-primary"
        >
          {url}
        </button>,
      );
    }
    lastIndex = tokenRe.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

type Block =
  | { type: "heading"; level: number; text: string }
  | { type: "quote"; lines: string[] }
  | { type: "list"; items: { indent: number; text: string }[] }
  | { type: "hr" }
  | { type: "paragraph"; lines: string[] };

function parseBlocks(markdown: string): Block[] {
  const lines = markdown.split("\n");
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    if (HR_RE.test(trimmed)) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }

    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      blocks.push({
        type: "heading",
        level: headingMatch[1].length,
        text: headingMatch[2].trim(),
      });
      i++;
      continue;
    }

    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      blocks.push({ type: "quote", lines: quoteLines });
      continue;
    }

    const listMatch = /^(\s*)[-*+]\s+(.+)$/.exec(rawLine);
    if (listMatch) {
      const items: { indent: number; text: string }[] = [];
      while (i < lines.length) {
        const m = /^(\s*)[-*+]\s+(.+)$/.exec(lines[i]);
        if (!m) break;
        items.push({
          indent: Math.floor(m[1].length / 2),
          text: m[2].trim(),
        });
        i++;
      }
      blocks.push({ type: "list", items });
      continue;
    }

    const paragraphLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !HR_RE.test(lines[i].trim()) &&
      !/^#{1,3}\s+/.test(lines[i].trim()) &&
      !lines[i].trim().startsWith(">") &&
      !/^\s*[-*+]\s+/.test(lines[i])
    ) {
      paragraphLines.push(lines[i].trim());
      i++;
    }
    if (paragraphLines.length > 0) {
      blocks.push({ type: "paragraph", lines: paragraphLines });
    }
  }

  return blocks;
}

interface ReleaseNotesViewProps {
  body: string;
  className?: string;
}

export function ReleaseNotesView({ body, className = "" }: ReleaseNotesViewProps) {
  const blocks = useMemo(() => {
    const trimmed = trimReleaseNotesForInApp(body);
    return trimmed ? parseBlocks(trimmed) : [];
  }, [body]);

  if (blocks.length === 0) return null;

  return (
    <div
      className={`flex flex-col gap-3 text-xs leading-relaxed text-on-surface-variant ${className}`}
    >
      {blocks.map((block, idx) => {
        switch (block.type) {
          case "heading":
            return (
              <h4
                key={idx}
                className={
                  block.level <= 2
                    ? "pt-1 text-[13px] font-semibold text-on-surface first:pt-0"
                    : "pt-0.5 text-xs font-medium text-on-surface"
                }
              >
                {renderInline(block.text)}
              </h4>
            );
          case "quote":
            return (
              <blockquote
                key={idx}
                className="border-l-2 border-primary/50 pl-3 text-xs text-on-surface/90"
              >
                {block.lines.map((line, lineIdx) => (
                  <Fragment key={lineIdx}>
                    {lineIdx > 0 && <br />}
                    {renderInline(line)}
                  </Fragment>
                ))}
              </blockquote>
            );
          case "list":
            return (
              <ul key={idx} className="flex flex-col gap-1.5">
                {block.items.map((item, itemIdx) => (
                  <li
                    key={itemIdx}
                    className="flex items-start gap-2"
                    style={
                      item.indent > 0
                        ? { paddingLeft: `${Math.min(item.indent, 3) * 14}px` }
                        : undefined
                    }
                  >
                    <span className="mt-[7px] h-1 w-1 shrink-0 rounded-full bg-on-surface-variant/65" />
                    <span className="min-w-0 flex-1">
                      {renderInline(item.text)}
                    </span>
                  </li>
                ))}
              </ul>
            );
          case "hr":
            return <div key={idx} className="my-1 h-px bg-outline-variant/35" />;
          case "paragraph":
            return (
              <p key={idx}>
                {block.lines.map((line, lineIdx) => (
                  <Fragment key={lineIdx}>
                    {lineIdx > 0 && <br />}
                    {renderInline(line)}
                  </Fragment>
                ))}
              </p>
            );
        }
      })}
    </div>
  );
}
