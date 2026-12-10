import { Suspense } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Skeleton } from "@/components/ui/skeleton";
import { getProject } from "@/app/actions";
import { knowledgeRulesStatus, knowledgeStatus, listDocuments } from "@/app/knowledge/actions";
import { KnowledgeView } from "./knowledge-view";

// A project's knowledge base: documents the Assistant consults and review
// rules are generated from. ?doc=3 opens a document's preview; &passage=12
// scrolls it to passage K12.
export default function KnowledgePage({ params, searchParams }: PageProps<"/projects/[id]/knowledge">) {
  return (
    <main className="mx-auto w-full max-w-6xl px-4 py-8">
      <Suspense fallback={<KnowledgeSkeleton />}>
        <Knowledge params={params} searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

type KnowledgeProps = {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

async function Knowledge({ params, searchParams }: KnowledgeProps) {
  const id = Number((await params).id);
  if (!Number.isInteger(id)) {
    notFound();
  }

  const { project } = await getProject(id).catch(() => notFound());
  const [documents, status, rulesJob] = await Promise.all([listDocuments(id), knowledgeStatus(id), knowledgeRulesStatus(id)]);
  const query = await searchParams;
  const requested = Number(query.doc);
  const passage = Number(query.passage);

  return (
    <div className="flex flex-col gap-6">
      <header className="min-w-0">
        <Link href={`/projects/${id}`} className="mb-1 inline-block text-xs text-muted-foreground hover:text-foreground">
          ← {project.name}
        </Link>
        <h1 className="text-2xl font-semibold tracking-tight">Knowledge base</h1>
        <p className="max-w-2xl text-sm leading-6 text-muted-foreground">
          Specs, decisions, conventions and policies of this project. The Assistant consults them when it answers, plans and implements, and cites them as [K12]. Review rules can be generated from them.
        </p>
      </header>

      <KnowledgeView
        projectId={id}
        documents={documents}
        initialStatus={status}
        initialRulesJob={rulesJob}
        initialDocId={documents.some((d) => d.id === requested) ? requested : null}
        initialPassageId={Number.isInteger(passage) && passage > 0 ? passage : null}
      />
    </div>
  );
}

function KnowledgeSkeleton() {
  return (
    <div className="flex flex-col gap-6">
      <div className="space-y-2">
        <Skeleton className="h-3 w-24" />
        <Skeleton className="h-6 w-48" />
        <Skeleton className="h-4 w-96 max-w-full" />
      </div>
      <Skeleton className="h-32 w-full" />
      <Skeleton className="h-64 w-full" />
    </div>
  );
}
