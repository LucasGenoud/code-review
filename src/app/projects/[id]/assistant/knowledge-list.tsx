"use client";

import Link from "next/link";
import { BookOpen, Settings2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DOC_FORMAT_LABELS, DocRole, type DocumentView } from "@/lib/knowledge";
import { GuideBadge } from "@/components/guide-badge";

// The knowledge base in the Assistant's sidebar: what the Assistant can
// consult, and a link to manage it.

type Props = { projectId: number; documents: DocumentView[] };

export function KnowledgeList({ projectId, documents }: Props) {
  const manage = (
    <Button variant="outline" size="sm" className="w-full" render={<Link href={`/projects/${projectId}/knowledge`} />} nativeButton={false}>
      <Settings2 />
      Manage knowledge base
    </Button>
  );

  if (documents.length === 0) {
    return (
      <div className="flex flex-col items-center gap-3 px-3 py-8 text-center text-xs text-muted-foreground">
        <BookOpen className="size-4" aria-hidden />
        <p>No documents yet. Add specs, ADRs or guides: the Assistant checks them when it plans and implements.</p>
        {manage}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <ul className="flex flex-col gap-0.5">
        {documents.map((d) => (
          <li key={d.id}>
            <Link
              href={`/projects/${projectId}/knowledge?doc=${d.id}`}
              className="flex flex-col rounded-md px-2 py-1.5 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              <span className="flex items-center gap-1.5">
                <span className="truncate text-sm">{d.title}</span>
                {d.role === DocRole.Guide && <GuideBadge />}
              </span>
              <span className="text-[11px] text-muted-foreground">
                {DOC_FORMAT_LABELS[d.format]} · {d.passages} passages
              </span>
            </Link>
          </li>
        ))}
      </ul>
      {manage}
    </div>
  );
}
