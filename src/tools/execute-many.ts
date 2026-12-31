import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { executeCommand, executeCommandInputSchema } from './execute-command.js';
import { SSHConnectionManager } from '../services/ssh-connection-manager.js';
import { withExecLogBatch } from '../services/exec-log-retention.js';
import { executionResultShape, newExecutionResult, type ExecutionResult } from '../utils/execution-result.js';
import { ToolError, toToolError } from '../utils/tool-error.js';

const {connectionName, ...commandFields} = executeCommandInputSchema;
const groupLimits = {
  concurrency: z.number().int().min(1).max(8).default(4).describe('Maximum active items. Use 1 for serial execution. Every item is attempted even if another fails.'),
  maxTotalBytes: z.number().int().min(16).max(1048576).default(65536).describe('Output payload budget divided equally between items. Individual maxBytes also applies. Metadata and notices are additional.'),
};
const groupOutput = {
  results: z.array(z.object(executionResultShape)),
  succeeded: z.number().int(),
  failed: z.number().int(),
  elapsedMs: z.number().int().nonnegative(),
};
const targetTimeout = z.number().int().positive().max(24 * 60 * 60 * 1000).optional();
export const executeManyInputSchema = {
  ...commandFields,
  ...groupLimits,
  targets: z.array(z.string().min(1)).min(1).max(16).refine(v => new Set(v).size === v.length, 'targets must be unique'),
  timeoutMs: targetTimeout.describe('Timeout in ms for each connection and command if perTargetTimeoutMs is omitted. Default 10000.'),
  perTargetTimeoutMs: targetTimeout.describe('Overrides timeoutMs for each target. Applies separately to connection, channel open and execution.'),
};
const itemSchema = z.strictObject(commandFields);
export const executeBatchInputSchema = {
  connectionName,
  ...groupLimits,
  timeoutMs: commandFields.timeoutMs.describe('Default command timeout in ms for this batch. An individual timeoutMs overrides it.'),
  outputMode: commandFields.outputMode.describe('Default output mode for this batch. Choose onError to show output only for failures. Individual items may override it.'),
  commands: z.array(z.union([z.string().min(1),itemSchema])).min(1).max(16).describe('Command strings or independent ssh_exec objects on the same connection. Use objects for scripts, steps, actions and per-item options. No shared shell state.'),
};

type Item = z.infer<typeof itemSchema> & {connectionName: string};

/** Share the same limits, validation, activity records and result ordering for both tools. */
async function executeGroup(items: Item[], concurrency: number, maxTotalBytes: number, mode: 'batch' | 'many') {
  const start = performance.now();
  const manager = SSHConnectionManager.getInstance();
  const results = new Array<ExecutionResult>(items.length);
  const budget = Math.floor(maxTotalBytes / items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const index = cursor++;
      const item = items[index];
      const args = {...item, maxBytes: Math.min(item.maxBytes, budget)};
      const run = async (): Promise<ExecutionResult> => {
        try {
          const name = manager.resolveConnectionName(item.connectionName);
          if (mode === 'batch' && manager.getConfig(name).transportMode === 'shell') {
            throw new ToolError('UNSUPPORTED_IN_SHELL_MODE', 'ssh_exec_batch requires exec transport. Use individual ssh_exec calls for a shared shell.');
          }
          const response = await executeCommand(args, mode === 'many' ? {connectionTimeoutMs:item.timeoutMs} : undefined);
          return response.structuredContent;
        } catch (error) {
          const failure = toToolError(error, 'UNKNOWN_ERROR');
          manager.activity?.log.markFailed();
          return {...newExecutionResult(item.steps?.length), connectionName: item.connectionName, failureStage:'validation',
            output:failure.message, error:{code:failure.code,message:failure.message,retriable:failure.retriable}};
        }
      };
      results[index] = manager.activity
        ? await manager.activity.log.run('ssh_exec', 'mcp', args, item.connectionName, run)
        : await run();
    }
  }
  await withExecLogBatch(() => Promise.all(Array.from({length: Math.min(concurrency, items.length)}, worker)));
  const succeeded = results.filter(r => r.completed && r.exitCode === 0 && !r.error).length;
  const failed = results.length - succeeded;
  if (failed) manager.activity?.log.markFailed();
  const text = results.map((r, i) => {
    const status = r.error?.code ?? (r.completed ? `exit ${r.exitCode}` : 'incomplete');
    if (mode === 'batch') return [`[${i + 1}] ${status} (${r.elapsedMs} ms)`, r.output].filter(Boolean).join('\n');
    return `${r.connectionName}: ${status}${r.fullOutputPath ? `; log ${r.fullOutputPath}` : ''}`;
  }).join('\n');
  return {isError: failed > 0, structuredContent: {results, succeeded, failed, elapsedMs: Math.round(performance.now() - start)},
    content: [{type:'text' as const, text}]};
}

export function registerExecuteManyTool(server: McpServer) {
  server.registerTool('ssh_exec_many', {
    description: 'Run the same command/script/steps/action on 1–16 explicitly named connections with bounded concurrency. Returns ordered per-host structured results, separate exit codes and full log paths. No fallback target and no automatic retries or rollback. Use concurrency=1 for serial runs; all targets are attempted. Text is a compact summary; full output is in structuredContent.results.',
    inputSchema: executeManyInputSchema,
    outputSchema: groupOutput,
  }, async ({targets, concurrency, maxTotalBytes, perTargetTimeoutMs, ...args}) => {
    const timeoutMs = perTargetTimeoutMs ?? args.timeoutMs ?? 10000;
    return executeGroup(targets.map(connectionName => ({...args, connectionName, timeoutMs})), concurrency, maxTotalBytes, 'many');
  });

  server.registerTool('ssh_exec_batch', {
    description: 'Run 1–16 independent commands on one connection using separate exec channels. Each item has its own environment, timeout, exit status and output. Results follow input order. All items are attempted without retries or rollback. Use ssh_exec steps for dependent work sharing a directory or variables. Requires exec transport.',
    inputSchema: executeBatchInputSchema,
    outputSchema: {...groupOutput, error: executionResultShape.error.optional()},
  }, async ({connectionName, commands, concurrency, maxTotalBytes, timeoutMs, outputMode}) => {
    const manager = SSHConnectionManager.getInstance();
    const name = manager.resolveConnectionName(connectionName);
    const limit = Math.min(concurrency, manager.getConfig(name).maxConcurrentChannels ?? 8);
    const items = commands.map(command => {
      const item = typeof command === 'string' ? itemSchema.parse({command}) : command;
      return {...item, connectionName:name, timeoutMs:item.timeoutMs ?? timeoutMs, outputMode:item.outputMode ?? outputMode};
    });
    return executeGroup(items, limit, maxTotalBytes, 'batch');
  });
}
