"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { BookOpen, ChevronLeft, ChevronRight, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Markdown } from "@/components/chat/markdown";
import { passageLabel, type PassageDetail } from "@/lib/knowledge";
import { passageDetail } from "@/app/knowledge/actions";

// A knowledge base passage cited as [K12] in an answer: its text, the
// previous and next passages of its document, and the document on the
// Knowledge page scrolled to it.
//
//   Payments spec                       K12 · Payments spec › Refunds
//   …passage text…
//   [‹ Previous] 3 of 7 [Next ›]                         [Open document]

// onOpen: shows another passage, e.g. the next one.
type Props = { projectId: number; passageId: number | null; onOpen: (id: number) => void; onClose: () => void };

type Loaded = { id: number; passage: PassageDetail } | { id: number; error: string };

const NO_FINDINGS = new Set<number>();

export function PassageSheet({ projectId, passageId, onOpen, onClose }: Props) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const current = loaded && loaded.id === passageId ? loaded : null;

  useEffect(() => {
    if (passageId === null || loaded?.id === passageId) {
      return;
    }

    void passageDetail(projectId, passageId).then((result) =>
      setLoaded(result.error !== undefined ? { id: passageId, error: result.error } : { id: passageId, passage: result.data }),
    );
  }, [projectId, passageId, loaded]);

  const passage = current && "passage" in current ? current.passage : null;

  return (
    <Sheet open={passageId !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right" className="w-full gap-0 p-0 data-[side=right]:sm:max-w-2xl">
        <SheetHeader className="border-b pr-12">
          <SheetTitle className="flex items-center gap-2 text-sm">
            <BookOpen className="size-4 text-violet-500" aria-hidden />
            <span className="truncate">{passage ? passage.title : `K${passageId}`}</span>
          </SheetTitle>
          <SheetDescription className="truncate">{passage ? `K${passage.id} · ${passageLabel(passage.title, passage.heading)}` : "Knowledge base passage"}</SheetDescription>
        </SheetHeader>

        <div className="min-h-0 flex-1 overflow-auto px-4 py-3 text-sm leading-relaxed">
          {!current && (
            <p className="flex items-center gap-2 text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" aria-hidden />
              Loading…
            </p>
          )}
          {current && "error" in current && <p className="text-red-700 dark:text-red-300">{current.error}</p>}
          {passage && <Markdown text={passage.text} findingIds={NO_FINDINGS} onCite={() => {}} />}
        </div>

        {passage && (
          <div className="flex items-center gap-2 border-t px-4 py-2">
            <Button variant="ghost" size="sm" disabled={passage.previous === null} onClick={() => passage.previous !== null && onOpen(passage.previous)}>
              <ChevronLeft />
              Previous
            </Button>
            <span className="text-xs text-muted-foreground">
              {passage.position} of {passage.total}
            </span>
            <Button variant="ghost" size="sm" disabled={passage.next === null} onClick={() => passage.next !== null && onOpen(passage.next)}>
              Next
              <ChevronRight />
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="ml-auto"
              render={<Link href={`/projects/${projectId}/knowledge?doc=${passage.documentId}&passage=${passage.id}`} />}
              nativeButton={false}
            >
              Open document
            </Button>
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}
