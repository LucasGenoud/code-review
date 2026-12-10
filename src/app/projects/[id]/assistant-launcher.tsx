"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowUp, BookOpen, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { CHAT_MODES, ChatMode } from "@/lib/chat";

// The project page's first card: ask the Assistant without leaving the
// page. Sending opens a new conversation that asks right away.
//
//   ┌ ✦ Assistant ─────────────────── 3 documents · Knowledge base ┐
//   │ [ Ask, plan or implement something…                      ↑ ] │
//   │ [Ask|Plan|Implement]                         Open Assistant → │
//   └──────────────────────────────────────────────────────────────┘

const MODES = [ChatMode.Ask, ChatMode.Docs, ChatMode.Plan, ChatMode.Implement];

type Props = { projectId: number; documents: number };

export function AssistantLauncher({ projectId, documents }: Props) {
  const router = useRouter();
  const [text, setText] = useState("");
  const [mode, setMode] = useState(ChatMode.Ask);
  const base = `/projects/${projectId}/assistant`;

  function ask() {
    if (!text.trim()) {
      return;
    }

    router.push(`${base}?${new URLSearchParams({ q: text.trim(), mode })}`);
  }

  return (
    <Card role="region" aria-label="Assistant">
      <CardContent className="flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <Sparkles className="size-4 text-violet-500" aria-hidden />
          <h2 className="font-semibold">Assistant</h2>
          <Link href={`/projects/${projectId}/knowledge`} className="ml-auto flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
            <BookOpen className="size-3.5" aria-hidden />
            {documents === 0 ? "Add a knowledge base" : `${documents} ${documents === 1 ? "document" : "documents"} · Knowledge base`}
          </Link>
        </div>

        <form
          className="relative"
          onSubmit={(e) => {
            e.preventDefault();
            ask();
          }}
        >
          <Textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                ask();
              }
            }}
            placeholder={CHAT_MODES[mode].placeholder}
            aria-label="Question for the Assistant"
            className="min-h-16 resize-none pr-12"
          />
          <Button type="submit" size="icon-sm" className="absolute right-2 bottom-2" aria-label="Ask" disabled={!text.trim()}>
            <ArrowUp />
          </Button>
        </form>

        <div className="flex flex-wrap items-center gap-2">
          <ToggleGroup
            size="sm"
            spacing={0}
            value={[mode]}
            onValueChange={(values) => values[0] && setMode(values[0] as ChatMode)}
            aria-label="Assistant mode"
            className="rounded-md border"
          >
            {MODES.map((m) => (
              <ToggleGroupItem key={m} value={m} title={CHAT_MODES[m].hint} className="h-6 px-2 text-[11px]">
                {CHAT_MODES[m].label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <span className="hidden text-xs text-muted-foreground sm:inline">{CHAT_MODES[mode].hint}</span>
          <Button variant="ghost" size="sm" className="ml-auto" render={<Link href={base} />} nativeButton={false}>
            Open Assistant →
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
