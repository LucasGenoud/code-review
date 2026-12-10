"use client";

import type { FileUIPart } from "ai";
import { FileText, X } from "lucide-react";
import { Button } from "@/components/ui/button";

// Files attached to a chat message, as data URLs in `file` parts. Images
// and PDFs keep their type; other files must be text (code, logs, JSON)
// and go as text/plain, which the server inlines for the model.
//
//   [🖼 screenshot.png ×] [📄 server.log ×]

export const MAX_FILES = 10;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_FILE_MB = MAX_FILE_BYTES / 1024 / 1024;
// A NUL byte in this many first bytes marks a binary file.
const SNIFF_BYTES = 8192;
const NUL = 0;
const TEXT_TYPE = "text/plain";
const PDF_TYPE = "application/pdf";
const IMAGE_PREFIX = "image/";

// A dropped, pasted or picked file as a message part. Throws a readable
// error for files the model can't take, e.g. "app.zip: binary files can't
// be attached".
export async function readAttachment(file: File): Promise<FileUIPart> {
  if (file.size > MAX_FILE_BYTES) {
    throw new Error(`${file.name}: larger than ${MAX_FILE_MB} MB`);
  }

  if (isFileType(file.type)) {
    return { type: "file", mediaType: file.type, filename: file.name, url: await dataUrl(file) };
  }

  const head = new Uint8Array(await file.slice(0, SNIFF_BYTES).arrayBuffer());
  if (head.includes(NUL)) {
    throw new Error(`${file.name}: binary files can't be attached, only images, PDFs and text`);
  }

  return { type: "file", mediaType: TEXT_TYPE, filename: file.name, url: await dataUrl(new Blob([file], { type: TEXT_TYPE })) };
}

export function isImage(part: FileUIPart): boolean {
  return part.mediaType.startsWith(IMAGE_PREFIX);
}

function isFileType(type: string): boolean {
  return type.startsWith(IMAGE_PREFIX) || type === PDF_TYPE;
}

function dataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error("Couldn't read the file"));
    reader.readAsDataURL(blob);
  });
}

// Thumbnails for images, name chips for other files. onRemove: shows ×.
export function AttachmentList({ files, onRemove }: { files: FileUIPart[]; onRemove?: (index: number) => void }) {
  return (
    <ul className="flex flex-wrap gap-1.5" aria-label="Attachments">
      {files.map((f, i) => (
        <li key={`${f.filename}-${i}`} className="flex max-w-56 items-center gap-1.5 rounded-md border bg-background py-0.5 pr-0.5 pl-1 text-xs">
          {isImage(f) ? (
            // eslint-disable-next-line @next/next/no-img-element -- data URL, nothing to optimize
            <img src={f.url} alt="" className="size-6 rounded object-cover" />
          ) : (
            <FileText className="size-4 shrink-0 text-muted-foreground" />
          )}
          <span className="truncate" title={f.filename}>
            {f.filename ?? "file"}
          </span>
          {onRemove && (
            <Button type="button" size="icon-xs" variant="ghost" onClick={() => onRemove(i)} aria-label={`Remove ${f.filename ?? "file"}`}>
              <X />
            </Button>
          )}
        </li>
      ))}
    </ul>
  );
}
