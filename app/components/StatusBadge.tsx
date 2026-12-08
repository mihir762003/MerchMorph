const VARIANT_MAP: Record<string, "success" | "neutral" | "warning" | "critical" | "info"> = {
  IMPORTED: "success",
  SUCCEEDED: "success",
  COMPLETED: "success",
  READY_TO_IMPORT: "success",
  READY: "success",
  ACTIVE: "success",
  APPLIED: "success",
  SHOPIFY: "success",
  SHOPIFY_COLLECTION: "success",
  STORE_CATALOG: "info",
  PARSED: "info",
  FETCHING: "info",
  IMPORTING: "info",
  PROCESSING: "info",
  EDITING: "warning",
  EDITED: "warning",
  NEEDS_REVIEW: "warning",
  PARTIAL: "warning",
  LIMITED: "warning",
  AWAITING_SELECTION: "warning",
  PENDING: "neutral",
  QUEUED: "neutral",
  NOT_IMPORTED: "neutral",
  UNEDITED: "neutral",
  DRAFT: "neutral",
  FAILED: "critical",
  CANCELLED: "critical",
};

export function StatusBadge({ status }: { status: string }) {
  const normalized = (status || "").toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  const label = (status || "")
    .replaceAll("_", " ")
    .toLowerCase()
    .replace(/\b\w/g, (c) => c.toUpperCase());
  const variant = VARIANT_MAP[normalized] ?? "neutral";
  return <span className={`mm-pill mm-pill--${variant}`}>{label}</span>;
}
