import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { connectionName, remotePath } from './common.js';
import { SSHConnectionManager } from '../services/ssh-connection-manager.js';
import { listOptions, cleanupOptions, listTransfers, cleanupTransfers, runLocalTransfer, type LocalTransferArgs } from '../services/transfer-store.js';
import { toToolError } from '../utils/tool-error.js';

export const localPath = z.string().min(1).describe('Path on the MCP host, relative to its working directory or absolute. ssh_server_list shows allowed local roots.');
export const transferInputs = {
  connectionName, remotePath,
  concurrency: z.number().int().min(1).max(8).default(4).describe('Parallel files per directory on one SFTP channel. Use 1 for serial execution.'),
  exclude: z.array(z.string().min(1).max(1000)).max(100).optional().describe('Directory transfers only. Skip matching relative paths or basenames, including entire directories. Example: ["node_modules", ".git", "**/*.log"].'),
  timeoutMs: z.number().int().positive().max(604800000).optional().describe('Minimum SFTP operation timeout in ms. Large files get a size-based extension.'),
  verifySha256: z.boolean().optional().describe('Single regular file only. Verify the staged destination by reading it back before publication.'),
  resumable: z.boolean().optional().describe('Single regular file. Enables verification and retains interrupted partials.'),
  transferId: z.string().uuid().optional().describe('Retry with the same connection and both original paths. The saved prefix is verified first.'),
};
function result(data: Record<string, unknown>) {
  return {content: [{type: 'text' as const, text: JSON.stringify(data)}], structuredContent: data};
}
function failed(error: unknown) {
  const e = toToolError(error, 'UNKNOWN_ERROR');
  const detail = {code: e.code, message: e.message, retriable: e.retriable};
  const extra = Object.fromEntries(['transferId', 'localPath', 'temporaryPath', 'resumable', 'published']
    .filter(key => Object.hasOwn(e, key)).map(key => [key, Reflect.get(e, key)]));
  return {isError: true, ...result({...detail, ...extra})};
}
export async function handleTransfer(direction: 'upload' | 'download', args: LocalTransferArgs) {
  try { return result(await runLocalTransfer(SSHConnectionManager.getInstance(), direction, args)); }
  catch (error) { return failed(error); }
}

export function registerTransferManagement(server: McpServer) {
  server.registerTool('ssh_transfer_list', {
    description: 'List local transfers/ files, sizes, provenance, protection status and recent completed upload/download history. No SSH connection is opened.',
    inputSchema: listOptions,
  }, args => {
    try { return result(listTransfers(args)); } catch (error) { return failed(error); }
  });
  server.registerTool('ssh_transfer_cleanup', {
    description: 'Preview removal of unchanged downloads in transfers/ by age or oldest first to meet a size target. Defaults to 30 days if no filter. Protects other files. To delete, repeat filters with dryRun=false and expectedPreview=previewId.',
    inputSchema: cleanupOptions,
  }, args => {
    try { return result(cleanupTransfers(args)); } catch (error) { return failed(error); }
  });
}
