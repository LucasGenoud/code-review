"use client";

import { useState, useTransition } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { AGENT_LIMITS } from "@/lib/chat";
import { saveAgentSettings, type AgentSettings } from "@/app/settings/actions";

// How many explorer sub-agents the chat may spawn per answer.
export function AssistantSection({ settings }: { settings: AgentSettings }) {
  const [maxAgents, setMaxAgents] = useState(String(settings.maxAgents));
  const [pending, startTransition] = useTransition();
  const dirty = maxAgents !== String(settings.maxAgents);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    startTransition(async () => {
      const result = await saveAgentSettings({ maxAgents: Number(maxAgents) });
      if (result.error) {
        toast.error(result.error);
        return;
      }

      toast.success("Assistant settings saved");
    });
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-5 rounded-xl border bg-card p-4">
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="max-agents">Sub-agents per answer</Label>
        <Input
          id="max-agents"
          type="number"
          min={AGENT_LIMITS.min}
          max={AGENT_LIMITS.max}
          value={maxAgents}
          onChange={(e) => setMaxAgents(e.target.value)}
          className="w-28"
          required
        />
        <p className="text-xs text-muted-foreground">
          Explorers the chat may spawn for one answer. They run in parallel and share a key-value memory with the chat. 0 turns them off.
        </p>
      </div>

      <div className="flex justify-end">
        <Button type="submit" disabled={!dirty || pending}>
          {pending && <Loader2 className="animate-spin" />}
          Save
        </Button>
      </div>
    </form>
  );
}
