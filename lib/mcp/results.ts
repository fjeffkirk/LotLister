export type McpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

export interface McpToolResultBody {
  content: McpContentBlock[];
  /** Read by the model and by an attached widget. */
  structuredContent?: Record<string, unknown>;
  /** Delivered only to an attached widget. The model never sees it. */
  _meta?: Record<string, unknown>;
  isError?: boolean;
}

/** A tool result sent as-is, instead of being wrapped as one JSON text block. */
export class McpToolResult {
  constructor(readonly body: McpToolResultBody) {}
}

export interface McpResourceContents {
  uri: string;
  mimeType: string;
  text: string;
  _meta?: Record<string, unknown>;
}

export interface McpResource {
  uri: string;
  name: string;
  description?: string;
  mimeType: string;
  read: (origin: string) => McpResourceContents;
}

const resources: McpResource[] = [];

export function registerResource(resource: McpResource): void {
  if (resources.some((existing) => existing.uri === resource.uri)) throw new Error(`Resource ${resource.uri} is already registered`);
  resources.push(resource);
}

export function listResources(): McpResource[] {
  return resources;
}

export function findResource(uri: string): McpResource | undefined {
  return resources.find((resource) => resource.uri === uri);
}
