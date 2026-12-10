import { Suspense } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { MessageSquare } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { ChatMode } from "@/lib/chat";
import { codebaseChatModel, getProject, listCodebaseThreads, listProjectNotes, loadCodebaseThread } from "@/app/actions";
import { listDocuments } from "@/app/knowledge/actions";
import { AssistantView } from "./assistant-view";

// The Assistant: read-only Q&A, plans and implementations from the working
// tree and the knowledge base, with a history of conversations.
// ?thread=12 opens one; none = a new conversation; ?q=…&mode=plan asks
// a first question right away.
export default function AssistantPage({ params, searchParams }: PageProps<"/projects/[id]/assistant">) {
  return (
    <main className="flex h-[calc(100dvh-3rem)] min-h-0 w-full">
      <Suspense fallback={<AssistantSkeleton />}>
        <Assistant params={params} searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

type AssistantProps = {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

async function Assistant({ params, searchParams }: AssistantProps) {
  const id = Number((await params).id);
  if (!Number.isInteger(id)) {
    notFound();
  }

  const { project } = await getProject(id).catch(() => notFound());
  const [threads, model, notes, documents] = await Promise.all([listCodebaseThreads(id), codebaseChatModel(id), listProjectNotes(id), listDocuments(id)]);
  if (!model) {
    return <NoModel projectId={id} />;
  }

  // An unknown or foreign id opens a new conversation instead.
  const query = await searchParams;
  const requested = Number(query.thread);
  const threadId = threads.some((t) => t.id === requested) ? requested : null;
  const messages = threadId === null ? [] : await loadCodebaseThread(id, threadId);
  const question = threadId === null && typeof query.q === "string" && query.q.trim() ? query.q.trim() : null;
  const mode = Object.values(ChatMode).find((m) => m === query.mode) ?? ChatMode.Ask;

  return (
    <AssistantView
      project={{ id, name: project.name }}
      model={model}
      initialThreads={threads}
      initialThreadId={threadId}
      initialMessages={messages}
      initialNotes={notes}
      documents={documents}
      initialQuestion={question === null ? null : { text: question, mode }}
    />
  );
}

function NoModel({ projectId }: { projectId: number }) {
  return (
    <Empty className="m-auto">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <MessageSquare />
        </EmptyMedia>
        <EmptyTitle>No model configured</EmptyTitle>
        <EmptyDescription>The Assistant needs the project&apos;s model or a default model.</EmptyDescription>
      </EmptyHeader>
      <EmptyContent className="flex-row justify-center">
        <Button variant="outline" render={<Link href={`/projects/${projectId}`} />} nativeButton={false}>
          Back to project
        </Button>
        <Button render={<Link href="/settings" />} nativeButton={false}>
          Open settings
        </Button>
      </EmptyContent>
    </Empty>
  );
}

function AssistantSkeleton() {
  return (
    <>
      <div className="hidden w-64 flex-col gap-2 border-r p-3 md:flex">
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-6 w-3/4" />
        <Skeleton className="h-6 w-2/3" />
      </div>
      <div className="flex flex-1 flex-col gap-3 p-4">
        <Skeleton className="h-6 w-48" />
        <Skeleton className="mx-auto mt-auto h-20 w-full max-w-3xl" />
      </div>
    </>
  );
}
