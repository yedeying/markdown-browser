#!/usr/bin/env bun
/**
 * vmd-mcp-server
 *
 * MCP server for vmd shared file/folder API.
 * Connects AI agents to vmd share links for browsing directories,
 * reading files, and searching content - all read-only via share tokens.
 *
 * Configuration (environment variables):
 *   VMD_BASE_URL    - vmd server base URL, e.g. http://localhost:8197
 *   VMD_SHARE_TOKEN - share token from vmd (get from share dialog)
 *   VMD_MOUNT_ALIAS - optional mount alias for multi-mount mode (e.g. "docs")
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import axios, { AxiosError } from "axios";
import { z } from "zod";

// ============================================================
// Configuration
// ============================================================

const BASE_URL = process.env.VMD_BASE_URL?.replace(/\/$/, "") ?? "";
const SHARE_TOKEN = process.env.VMD_SHARE_TOKEN ?? "";
const MOUNT_ALIAS = (process.env.VMD_MOUNT_ALIAS ?? "").trim().replace(/^\/+|\/+$/g, "");
const CHARACTER_LIMIT = 25000;

function validateConfig(): void {
  const missing: string[] = [];
  if (!BASE_URL) missing.push("VMD_BASE_URL");
  if (!SHARE_TOKEN) missing.push("VMD_SHARE_TOKEN");
  if (missing.length > 0) {
    console.error(
      `ERROR: Missing required environment variables: ${missing.join(", ")}\n` +
      `  VMD_BASE_URL    - vmd server URL, e.g. http://localhost:8197\n` +
      `  VMD_SHARE_TOKEN - share token from the vmd share dialog\n` +
      `  VMD_MOUNT_ALIAS - optional mount alias when vmd runs in --workspace multi mode`
    );
    process.exit(1);
  }
}

export function shareApiUrl(path: string): string {
  const mountPrefix = MOUNT_ALIAS ? `/m/${encodeURIComponent(MOUNT_ALIAS)}` : "";
  return `${BASE_URL}${mountPrefix}/share/${encodeURIComponent(SHARE_TOKEN)}${path}`;
}

/** 按路径段分别编码，保留 '/' 分隔符，避免 '%2F' 被 Nginx/Traefik 反向代理拒绝 */
export function encodeRelPath(relPath: string): string {
  return relPath
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .split("/")
    .filter(Boolean)
    .map(encodeURIComponent)
    .join("/");
}

function maskToken(token: string): string {
  if (token.length <= 6) return "****";
  return `${token.slice(0, 4)}****${token.slice(-2)}`;
}

// ============================================================
// Types
// ============================================================

interface FileNode {
  name: string;
  type: "file" | "folder";
  path: string;
  size?: string;
  children?: FileNode[];
}

interface SearchMatch {
  lineNumber: number;
  lineContent: string;
}

interface SearchResult {
  filePath: string;
  fileName: string;
  matches: SearchMatch[];
}

// ============================================================
// Enums
// ============================================================

enum ResponseFormat {
  MARKDOWN = "markdown",
  JSON = "json",
}

// ============================================================
// HTTP client
// ============================================================

async function vmdGet<T>(path: string, params?: Record<string, string | number>): Promise<T> {
  const response = await axios.get<T>(shareApiUrl(path), {
    params,
    timeout: 15000,
    headers: { Accept: "application/json" },
  });
  const contentType = String(response.headers?.["content-type"] ?? "").toLowerCase();
  if (contentType.includes("text/html") || typeof response.data === "string") {
    throw new Error(
      "Unexpected HTML response from vmd server. If vmd runs in --workspace multi mode, set VMD_MOUNT_ALIAS."
    );
  }
  return response.data;
}

async function vmdGetText(path: string): Promise<string> {
  const response = await axios.get<string>(shareApiUrl(path), {
    timeout: 15000,
    responseType: "text",
  });
  return response.data;
}

// ============================================================
// Error handling
// ============================================================

function handleError(error: unknown): string {
  if (error instanceof AxiosError) {
    const axiosErr = error as AxiosError<{ error?: string }>;
    if (axiosErr.response) {
      const serverMsg = axiosErr.response.data?.error;
      switch (axiosErr.response.status) {
        case 400:
          if (serverMsg && /not a folder share/i.test(serverMsg)) {
            return "Error: This token is a single-file share (not a folder share). Call vmd_read_file directly with the shared file path.";
          }
          return `Error: Bad request${serverMsg ? ` (${serverMsg})` : ""}`;
        case 401:
          return "Error: Unauthorized. Check that VMD_MOUNT_ALIAS is set correctly for multi-mount mode and that the share token is valid.";
        case 410:
          return "Error: Share link has expired or does not exist. Ask the owner to generate a new share link.";
        case 403:
          return "Error: Access denied. This path is outside the shared scope.";
        case 404:
          return "Error: File or directory not found. Use vmd_list_files to browse available paths.";
        case 413:
          return "Error: File is too large for text preview.";
        default:
          return `Error: API request failed with status ${axiosErr.response.status}`;
      }
    }
    if (axiosErr.code === "ECONNABORTED") {
      return "Error: Request timed out. The vmd server may be slow or unavailable.";
    }
    if (axiosErr.code === "ECONNREFUSED") {
      return `Error: Cannot connect to vmd server at ${BASE_URL}. Make sure the server is running.`;
    }
  }
  return `Error: ${error instanceof Error ? error.message : String(error)}`;
}

// ============================================================
// Formatting helpers
// ============================================================

function renderTree(nodes: FileNode[], indent = 0): string {
  const lines: string[] = [];
  for (const node of nodes) {
    const prefix = "  ".repeat(indent);
    const icon = node.type === "folder" ? "📁" : "📄";
    const size = node.size ? ` (${node.size})` : "";
    lines.push(`${prefix}${icon} ${node.name}${size}  [${node.path}]`);
    if (node.type === "folder" && node.children?.length) {
      lines.push(...renderTree(node.children, indent + 1));
    }
  }
  return lines.join("\n");
}

function truncate(text: string, source: string): string {
  if (text.length <= CHARACTER_LIMIT) return text;
  return (
    text.slice(0, CHARACTER_LIMIT) +
    `\n\n[Truncated: response exceeded ${CHARACTER_LIMIT} chars. ` +
    `Use more specific paths or search queries to narrow results from ${source}.]`
  );
}

// ============================================================
// MCP Server
// ============================================================

const server = new McpServer({
  name: "vmd-mcp-server",
  version: "1.1.0",
});

// ─────────────────────────────────────────────────────────────
// Tool: vmd_list_files
// ─────────────────────────────────────────────────────────────
server.registerTool(
  "vmd_list_files",
  {
    title: "List vmd Shared Files",
    description: `List the directory tree of a vmd shared folder.

Returns all files and subdirectories accessible through the current folder share token.
Note: Only folder shares support listing; single-file shares return an error (use vmd_read_file directly).

Args:
  - response_format ('markdown' | 'json'): Output format (default: 'markdown')`,
    inputSchema: z.object({
      response_format: z
        .nativeEnum(ResponseFormat)
        .default(ResponseFormat.MARKDOWN)
        .describe("Output format: 'markdown' for human-readable or 'json' for raw data"),
    }).strict(),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async ({ response_format }) => {
    try {
      const tree = await vmdGet<FileNode[]>("/api/files");
      if (!Array.isArray(tree)) {
        throw new Error("Expected a directory tree array from /api/files");
      }

      if (response_format === ResponseFormat.JSON) {
        const text = truncate(JSON.stringify(tree, null, 2), "vmd_list_files");
        return {
          content: [{ type: "text", text }],
        };
      }

      const rendered = renderTree(tree);
      const text = truncate(
        `# Shared Files\n\n${rendered || "(empty)"}`,
        "vmd_list_files"
      );
      return { content: [{ type: "text", text }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: handleError(error) }] };
    }
  }
);

// ─────────────────────────────────────────────────────────────
// Tool: vmd_read_file
// ─────────────────────────────────────────────────────────────
server.registerTool(
  "vmd_read_file",
  {
    title: "Read vmd Shared File",
    description: `Read the content of a file from the vmd share.

Returns the raw text content of the specified file.
For folder shares, pass relative paths returned by vmd_list_files.
For single-file shares, pass the shared file's relative path configured by the owner.

Args:
  - path (string): Relative file path within the share, e.g. "src/client/App.tsx"`,
    inputSchema: z.object({
      path: z
        .string()
        .min(1, "Path cannot be empty")
        .describe('Relative file path within the share, e.g. "src/index.ts" or "README.md"'),
    }).strict(),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async ({ path }) => {
    try {
      const encoded = encodeRelPath(path);
      if (!encoded) {
        return { isError: true, content: [{ type: "text", text: "Error: Invalid empty path." }] };
      }
      const content = await vmdGetText(`/api/file/${encoded}`);
      const text = truncate(content, `vmd_read_file(${path})`);
      return { content: [{ type: "text", text }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: handleError(error) }] };
    }
  }
);

// ─────────────────────────────────────────────────────────────
// Tool: vmd_search
// ─────────────────────────────────────────────────────────────
server.registerTool(
  "vmd_search",
  {
    title: "Search vmd Shared Files",
    description: `Search files in a vmd shared folder by filename or content.

Two search modes:
  - name: Case-insensitive filename substring search
  - content: Full-text literal grep search across text/code files (up to 3 matching lines per file)

Args:
  - query (string): Search keyword or phrase
  - type ('name' | 'content'): Search mode (default: 'name')
  - response_format ('markdown' | 'json'): Output format (default: 'markdown')`,
    inputSchema: z.object({
      query: z
        .string()
        .min(1, "Query cannot be empty")
        .max(200, "Query must not exceed 200 characters")
        .describe('Search keyword or phrase, e.g. "ShareStore" or "import axios"'),
      type: z
        .enum(["name", "content"])
        .default("name")
        .describe("Search mode: 'name' for filename matching, 'content' for full-text grep"),
      response_format: z
        .nativeEnum(ResponseFormat)
        .default(ResponseFormat.MARKDOWN)
        .describe("Output format: 'markdown' for human-readable or 'json' for raw data"),
    }).strict(),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async ({ query, type, response_format }) => {
    try {
      const results = await vmdGet<SearchResult[]>("/api/search", { q: query, type });
      if (!Array.isArray(results)) {
        throw new Error("Expected a search result array from /api/search");
      }

      if (!results.length) {
        return {
          content: [{
            type: "text",
            text: `No files found matching '${query}' (${type} search). Try a different query or search type.`,
          }],
        };
      }

      if (response_format === ResponseFormat.JSON) {
        const text = truncate(JSON.stringify(results, null, 2), "vmd_search");
        return { content: [{ type: "text", text }] };
      }

      const lines: string[] = [
        `## Results for '${query}' (${type} search)`,
        `Found ${results.length} file${results.length !== 1 ? "s" : ""}`,
        "",
      ];
      for (const r of results) {
        lines.push(`### ${r.fileName}  [${r.filePath}]`);
        if (r.matches.length > 0) {
          for (const m of r.matches) {
            lines.push(`- Line ${m.lineNumber}: ${m.lineContent}`);
          }
        }
        lines.push("");
      }

      const text = truncate(lines.join("\n"), "vmd_search");
      return { content: [{ type: "text", text }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: handleError(error) }] };
    }
  }
);

// ============================================================
// Start
// ============================================================

async function main(): Promise<void> {
  validateConfig();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  const mountSuffix = MOUNT_ALIAS ? `/m/${MOUNT_ALIAS}` : "";
  console.error(
    `vmd-mcp-server started\n` +
    `  Base URL: ${BASE_URL}${mountSuffix}\n` +
    `  Token:    ${maskToken(SHARE_TOKEN)}`
  );
}

main().catch((error: unknown) => {
  console.error("Fatal error:", error instanceof Error ? error.message : String(error));
  process.exit(1);
});
