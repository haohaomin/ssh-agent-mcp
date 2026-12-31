import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { handleTransfer, localPath, transferInputs } from './local-transfers.js';

export function registerDownloadTool(server: McpServer) {
  server.registerTool('ssh_download', {
    description: 'Download a file or directory (skip symlinks, max 2000 files). Omit localPath to save to transfers/ with a unique name. The result includes the actual localPath. For resume supply the returned localPath.',
    inputSchema: {...transferInputs, localPath: localPath.optional(), overwrite: z.boolean().default(false).describe('Replace existing files at an explicit destination. Automatically named downloads never overwrite.')},
  }, args => handleTransfer('download', args));
}
