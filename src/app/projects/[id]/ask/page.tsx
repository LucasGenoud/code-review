import { redirect } from "next/navigation";

// "Ask the codebase" became the Assistant; old links keep working.
export default async function AskRedirect({ params, searchParams }: PageProps<"/projects/[id]/ask">) {
  const { id } = await params;
  const query = new URLSearchParams(Object.entries(await searchParams).flatMap(([k, v]) => (typeof v === "string" ? [[k, v]] : [])));
  redirect(`/projects/${id}/assistant${query.size > 0 ? `?${query}` : ""}`);
}
