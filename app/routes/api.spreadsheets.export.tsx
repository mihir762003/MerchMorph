import type { LoaderFunctionArgs } from "react-router";
import { requireShopContext } from "~/lib/tenant.server";
import { generateCatalogExport } from "~/services/spreadsheet/exporter";
import type { ExportFormat, ExportScope } from "~/services/spreadsheet/schema";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await requireShopContext(request);
  const url = new URL(request.url);

  const rawFormat = (url.searchParams.get("format") || "XLSX").toUpperCase();
  const format: ExportFormat =
    rawFormat === "CSV" || rawFormat === "ZIP" ? rawFormat : "XLSX";

  const rawScope = (url.searchParams.get("scope") || "ALL").toUpperCase();
  const scope: ExportScope =
    rawScope === "SELECTED" || rawScope === "EDITED" || rawScope === "READY"
      ? rawScope
      : "ALL";

  const selectedIds = (url.searchParams.get("ids") || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  try {
    const result = await generateCatalogExport(shop.id, {
      format,
      scope,
      selectedIds,
    });

    return new Response(new Uint8Array(result.buffer), {
      status: 200,
      headers: {
        "Content-Type": result.mimeType,
        "Content-Disposition": `attachment; filename="${result.fileName}"`,
        "Content-Length": String(result.buffer.byteLength),
      },
    });
  } catch (err) {
    return Response.json({ error: (err as Error).message }, { status: 400 });
  }
};
