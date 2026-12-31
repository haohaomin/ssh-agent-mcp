import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { handleTransfer, localPath, transferInputs } from './local-transfers.js';

export function registerUploadTool(server: McpServer) {
  server.registerTool('ssh_upload', {
    description: 'Upload a local file or directory (skip symlinks, max 2000 files). Verified/resumable uploads use OpenSSH hardlink or posix-rename for atomic publication.',
    inputSchema: {...transferInputs, localPath, overwrite: z.boolean().optional().describe('Regular uploads retain legacy overwrite behavior unless false. Verified/resumable uploads default to false.')},
  }, args => handleTransfer('upload', args));
}
