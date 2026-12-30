export const DIAGRAM_TABLE_MIME = "application/x-plc-db-table";

export interface DraggedTablePayload {
  sessionId: string;
  schema: string | null;
  name: string;
}

export function serializeDraggedTable(payload: DraggedTablePayload): string {
  return JSON.stringify(payload);
}

export function parseDraggedTable(raw: string): DraggedTablePayload | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<DraggedTablePayload>;
    if (typeof parsed.sessionId !== "string" || typeof parsed.name !== "string") return null;
    return {
      sessionId: parsed.sessionId,
      schema: typeof parsed.schema === "string" ? parsed.schema : null,
      name: parsed.name,
    };
  } catch {
    return null;
  }
}
