import path from "node:path";
import mammoth from "mammoth";
import { NodeHtmlMarkdown } from "node-html-markdown";
import { extractText, getDocumentProxy, getMeta } from "unpdf";
import { DocFormat } from "@/lib/knowledge";

// Document parsing: file bytes in any supported format → Markdown, so the
// knowledge base chunks every format the same way, at its headings.
//
//   .md .txt .rst        as is
//   .html .htm           → Markdown (headings, lists, tables, code)
//   .docx                → HTML (mammoth) → Markdown
//   .pdf                 text layer, "## Page N" per page
//   .csv .tsv            "Row N: column: value · column: value"
//   .json .yaml, code    fenced, as is

export type ParsedDocument = { format: DocFormat; title: string | null; text: string };

const EXTENSIONS: Record<string, DocFormat> = {
  ".md": DocFormat.Markdown,
  ".markdown": DocFormat.Markdown,
  ".mdx": DocFormat.Markdown,
  ".txt": DocFormat.Text,
  ".rst": DocFormat.Text,
  ".adoc": DocFormat.Text,
  ".html": DocFormat.Html,
  ".htm": DocFormat.Html,
  ".pdf": DocFormat.Pdf,
  ".docx": DocFormat.Docx,
  ".csv": DocFormat.Csv,
  ".tsv": DocFormat.Csv,
  ".json": DocFormat.Json,
  ".yaml": DocFormat.Yaml,
  ".yml": DocFormat.Yaml,
};

// Source files: kept as fenced code, language from the extension.
const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".py", ".java", ".kt", ".go", ".rs", ".rb", ".php", ".cs", ".swift", ".sql", ".proto", ".graphql", ".sh"]);

// Page chrome and scripts carry no knowledge.
const HTML_NOISE = /<(script|style|noscript|nav|footer|svg|iframe)\b[\s\S]*?<\/\1>/gi;
const HTML_TITLE = /<title[^>]*>([\s\S]*?)<\/title>/i;
const TSV = ".tsv";
// CSV cells: quoted ("a, b") or plain.
const CSV_CELL = /("(?:[^"]|"")*"|[^,]*)(,|$)/g;
// Rows rendered from a CSV; the rest are counted, not shown.
const MAX_CSV_ROWS = 5_000;

// The format of a file name, or null when unsupported.
export function docFormat(fileName: string): DocFormat | null {
  const ext = path.extname(fileName).toLowerCase();
  if (CODE_EXTENSIONS.has(ext)) {
    return DocFormat.Code;
  }

  return EXTENSIONS[ext] ?? null;
}

// Parses `bytes` by the file name's extension. Throws on unsupported
// formats and unreadable files.
export async function parseDocument(fileName: string, bytes: Buffer): Promise<ParsedDocument> {
  const format = docFormat(fileName);
  if (!format) {
    throw new Error(`Unsupported file type: ${path.extname(fileName) || fileName}`);
  }

  const ext = path.extname(fileName).toLowerCase().slice(1);
  const utf8 = () => bytes.toString("utf8").replace(/^﻿/, "");

  switch (format) {
    case DocFormat.Pdf:
      return pdf(bytes);
    case DocFormat.Docx:
      return docx(bytes);
    case DocFormat.Html:
      return html(utf8());
    case DocFormat.Csv:
      return { format, title: null, text: csv(utf8(), ext === TSV.slice(1) ? "\t" : ",") };
    case DocFormat.Json:
    case DocFormat.Yaml:
    case DocFormat.Code:
      return { format, title: null, text: `\`\`\`${ext}\n${utf8().trimEnd()}\n\`\`\`` };
    default:
      return { format, title: null, text: utf8() };
  }
}

async function pdf(bytes: Buffer): Promise<ParsedDocument> {
  const doc = await getDocumentProxy(new Uint8Array(bytes));
  const [{ text }, meta] = await Promise.all([extractText(doc, { mergePages: false }), getMeta(doc).catch(() => null)]);
  const pages = text.map((t, i) => `## Page ${i + 1}\n\n${t.trim()}`).filter((p) => !p.endsWith("\n\n"));
  if (pages.length === 0) {
    throw new Error("No text found in this PDF: scanned PDFs need OCR first");
  }

  const title = typeof meta?.info?.Title === "string" && meta.info.Title.trim() ? meta.info.Title.trim() : null;
  return { format: DocFormat.Pdf, title, text: pages.join("\n\n") };
}

async function docx(bytes: Buffer): Promise<ParsedDocument> {
  const { value } = await mammoth.convertToHtml({ buffer: bytes });
  return { format: DocFormat.Docx, title: null, text: toMarkdown(value) };
}

function html(source: string): ParsedDocument {
  const title = HTML_TITLE.exec(source)?.[1].trim() || null;
  return { format: DocFormat.Html, title, text: toMarkdown(source.replace(HTML_NOISE, "")) };
}

function toMarkdown(htmlText: string): string {
  return NodeHtmlMarkdown.translate(htmlText, { bulletMarker: "-", codeBlockStyle: "fenced" }).trim();
}

// One line per row, with its column names, so a passage stands alone:
//   name,limit\nGold,500 → "Row 1: name: Gold · limit: 500"
function csv(source: string, separator: string): string {
  const lines = source.split(/\r?\n/).filter((l) => l.trim());
  const split = (line: string) => (separator === "," ? csvCells(line) : line.split(separator)).map((c) => c.trim());
  const [header, ...rows] = lines.map(split);
  if (!header) {
    return "";
  }

  const shown = rows.slice(0, MAX_CSV_ROWS).map((cells, i) => `Row ${i + 1}: ${header.map((h, j) => `${h || `column ${j + 1}`}: ${cells[j] ?? ""}`).join(" · ")}`);
  const more = rows.length > MAX_CSV_ROWS ? `\n\n(${rows.length - MAX_CSV_ROWS} more rows not shown)` : "";
  return `Columns: ${header.join(", ")}\n\n${shown.join("\n")}${more}`;
}

// 'a,"b, c",d' → ["a", "b, c", "d"].
function csvCells(line: string): string[] {
  const cells: string[] = [];
  for (const m of line.matchAll(CSV_CELL)) {
    const cell = m[1];
    cells.push(cell.startsWith('"') ? cell.slice(1, -1).replace(/""/g, '"') : cell);
    if (m[2] === "") {
      break;
    }
  }

  return cells;
}
