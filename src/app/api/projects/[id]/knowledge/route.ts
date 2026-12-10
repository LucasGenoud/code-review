import { addUpload } from "@/server/services/knowledge";
import { InputError } from "@/server/services/errors";

const HTTP_BAD_REQUEST = 400;

// Uploads documents to the knowledge base: multipart, one or more "file"
// fields. Each file is parsed on its own; one failing doesn't stop the rest.
//   → { documents: DocumentView[], errors: ["logo.png: Unsupported file type: .png"] }
export async function POST(req: Request, ctx: RouteContext<"/api/projects/[id]/knowledge">) {
  const { id } = await ctx.params;
  const form = await req.formData().catch(() => null);
  const files = (form?.getAll("file") ?? []).filter((f): f is File => f instanceof File);
  if (files.length === 0) {
    return Response.json({ error: "No file uploaded" }, { status: HTTP_BAD_REQUEST });
  }

  const documents = [];
  const errors: string[] = [];
  for (const file of files) {
    try {
      documents.push(await addUpload(Number(id), file.name, Buffer.from(await file.arrayBuffer())));
    } catch (e) {
      if (!(e instanceof InputError)) {
        throw e;
      }

      errors.push(e.message);
    }
  }

  return Response.json({ documents, errors });
}
