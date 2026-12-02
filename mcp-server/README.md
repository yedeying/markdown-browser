# vmd-mcp-server

MCP server for vmd shared file/folder API. Lets AI agents browse directories, read files, and search content via read-only vmd share links.

## Setup

### 1. Build

```bash
cd mcp-server
bun install
bun run build
```

### 2. Create a share link in vmd

Open vmd, right-click a file or folder → Share, select expiry → copy the token from the generated URL.

### 3. Configure in your MCP client

```json
{
  "mcpServers": {
    "vmd": {
      "command": "bun",
      "args": ["/path/to/markdown-browser/mcp-server/dist/index.js"],
      "env": {
        "VMD_BASE_URL": "http://localhost:8888",
        "VMD_SHARE_TOKEN": "<your-share-token>",
        "VMD_MOUNT_ALIAS": ""
      }
    }
  }
}
```

## Tools

| Tool | Description |
|------|-------------|
| `vmd_list_files` | List the directory tree of a shared folder |
| `vmd_read_file` | Read a file's content by relative path |
| `vmd_search` | Search by filename (`type=name`) or full-text literal grep (`type=content`) |

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `VMD_BASE_URL` | Yes | vmd server URL, e.g. `http://localhost:8888` |
| `VMD_SHARE_TOKEN` | Yes | Share token from vmd share dialog |
| `VMD_MOUNT_ALIAS` | No | Mount alias when vmd runs in `--workspace` multi-mount mode (e.g. `docs`) |
