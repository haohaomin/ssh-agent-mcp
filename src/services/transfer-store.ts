import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { stateDirectory } from './durable-sessions.js';
import { ToolError } from '../utils/tool-error.js';
import { redactValue } from '../utils/output-redaction.js';
import type { SSHConnectionManager } from './ssh-connection-manager.js';
import type { TransferOptions, VerifiedFile, DirectoryStats } from './local-transfer.js';
import { assertUnrestricted } from '../utils/execution-policy.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const transferRoot = () => path.join(process.cwd(), 'transfers');
const inUse = new Map<symbol, {file: string; download: boolean}>();
const under = (file: string, dir: string) => file === dir || file.startsWith(dir + path.sep);
const occupied = (file: string, writing = true) => [...inUse.values()].some(active =>
  (writing || active.download) && (under(file, active.file) || under(active.file, file)));
const marker = (stat: fs.Stats) => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, stat.birthtimeMs].join('/');
const lstat = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });

function checkRoot(create = false) {
  const dir = transferRoot();
  if (create && !lstat(dir)) fs.mkdirSync(dir, {mode: 0o700, recursive: true});
  const stat = lstat(dir);
  if (stat && (!stat.isDirectory() || fs.realpathSync(dir) !== dir)) {
    throw new ToolError('LOCAL_PATH_NOT_ALLOWED', 'transfers must be a real directory in the working directory');
  }
  return !!stat;
}

function autoPath(remote: string) {
  checkRoot(true);
  const name = path.posix.basename(remote);
  if (!name || /[\\/\x00-\x1f]/.test(name) || name === '.' || name === '..' || name.startsWith('.ssh-mcp-')) {
    throw new ToolError('LOCAL_PATH_NOT_ALLOWED', 'Specify a localPath for this remote name');
  }
  const {name: stem, ext} = path.parse(name);
  let file = path.join(transferRoot(), name);
  for (let i = 1; occupied(file) || lstat(file); i++) {
    if (i > 10000) throw new Error('Choose a different localPath');
    file = path.join(transferRoot(), `${stem} (${i})${ext}`);
  }
  return file;
}

// Keep provenance outside the transfer tree. A manually copied file, a changed
// inode, or a missing/corrupt receipt can never be a cleanup candidate.
function metadata(folder: 'receipts' | 'history') {
  const dir = path.join(stateDirectory(), 'transfers', hash(transferRoot()), folder);
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  return dir;
}
type Receipt = { connectionName: string; remotePath: string; completedAt: string; identity: string };
const receipt = (dir: string, file: string) => path.join(dir, hash(file) + '.json');
function readJson(file: string) {
  try {
    const stat = lstat(file);
    if (stat?.isFile() && stat.size <= 65536) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { /* Unreadable records confer no ownership. */ }
  return undefined;
}
function save(file: string, data: unknown) {
  const temp = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(redactValue(data)), {flag: 'wx', mode: 0o600});
  fs.renameSync(temp, file);
}
function events(dir: string) {
  return fs.readdirSync(dir).filter(name => /^event-\d{13}-[0-9a-f-]{36}\.json$/.test(name)).sort().reverse();
}
export type LocalTransferArgs = Omit<TransferOptions, 'onFile' | 'onDirectory'> & {
  remotePath: string; localPath?: string; connectionName?: string; timeoutMs?: number;
};

export async function runLocalTransfer(manager: SSHConnectionManager, direction: 'upload' | 'download', args: LocalTransferArgs) {
  const connectionName = manager.resolveConnectionName(args.connectionName);
  assertUnrestricted(manager.getConfig(connectionName), 'Local transfer');
  const remotePath = manager.validateRemotePath(args.remotePath, connectionName);
  const download = direction === 'download';
  if (!args.localPath && (!download || args.transferId)) {
    throw new ToolError('COMMAND_VALIDATION_FAILED', 'Provide the original localPath when uploading or resuming');
  }
  const requested = args.localPath ?? autoPath(remotePath);
  if (download && under(path.resolve(requested), transferRoot())) checkRoot(true);
  const localPath = manager.validateLocalPath(requested, connectionName, download ? 'write' : 'read');
  if (occupied(localPath, download)) throw new ToolError('RESOURCE_BUSY', 'A transfer is using this local path');
  const overwrite = args.localPath ? args.overwrite : false;
  const existing = lstat(localPath);
  if (download && existing && !overwrite && !existing.isDirectory()) {
    throw new ToolError('LOCAL_FILE_EXISTS', 'Destination exists. Choose another localPath or set overwrite=true.');
  }
  let files = 0, bytes = 0, verified: VerifiedFile | undefined, warning: string | undefined;
  let directory: DirectoryStats | undefined;
  const started = performance.now();
  const options: TransferOptions = {
    ...args, overwrite,
    onDirectory(stats) { directory = stats; },
    onFile(file, remote, result) {
      files++;
      verified = result;
      try {
        const stat = fs.lstatSync(file);
        bytes += result?.bytes ?? stat.size;
        if (!download || !stat.isFile() || !under(file, transferRoot()) || fs.realpathSync(file) !== file) return;
        const dir = metadata('receipts');
        save(receipt(dir, file), {
          connectionName, remotePath: remote, identity: marker(stat), completedAt: new Date().toISOString(),
        });
      } catch { warning = 'File transferred, but transfer metadata could not be recorded'; }
    },
  };
  const operation = Symbol();
  inUse.set(operation, {file: localPath, download});
  try {
    const message = download
      ? await manager.download(remotePath, localPath, connectionName, args.timeoutMs, options)
      : await manager.upload(localPath, remotePath, connectionName, args.timeoutMs, options);
    const elapsedMs = Math.max(1, Math.round(performance.now() - started));
    const result = { direction, connectionName, localPath, remotePath, files, bytes, elapsedMs,
      completedAt: new Date().toISOString(), ...directory, ...verified };
    try {
      const dir = metadata('history');
      save(path.join(dir, `event-${Date.now()}-${randomUUID()}.json`), result);
      for (const old of events(dir).slice(1000)) fs.unlinkSync(path.join(dir, old));
    } catch { warning = 'Transfer completed, but history could not be maintained'; }
    return { message, ...result, warning };
  } finally { inUse.delete(operation); }
}

type InventoryItem = { name: string; localPath: string; stat: fs.Stats };

function inventory() {
  const files: InventoryItem[] = [];
  const root = transferRoot();
  if (!checkRoot()) return files;
  let count = 0;
  function walk(folder: string, depth: number) {
    if (depth > 64) throw new Error('Transfer directory is too deep');
    for (const name of fs.readdirSync(folder)) {
      if (++count > 50000) throw new Error('Transfer inventory exceeds 50000 entries');
      const file = path.join(folder, name);
      const stat = lstat(file);
      if (!stat || stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) { walk(file, depth + 1); continue; }
      if (stat.isFile()) files.push({name: path.relative(root, file), localPath: file, stat});
    }
  }
  walk(root, 0);
  return files;
}

function newest(a: InventoryItem, b: InventoryItem) {
  return b.stat.mtimeMs - a.stat.mtimeMs || a.name.localeCompare(b.name);
}

// Resolve receipts only after pagination for browsing. Cleanup always reads
// the entire live set, and checks each identity again immediately before unlink.
function describeFile(dir: string, {name, localPath, stat}: InventoryItem) {
  const info: Receipt | undefined = readJson(receipt(dir, localPath));
  const identity = marker(stat);
  const status = occupied(localPath) ? 'active' : path.basename(name).startsWith('.ssh-mcp-') ? 'partial'
    : !info ? 'untracked' : info.identity === identity && stat.nlink === 1 ? 'managed' : 'modified';
  return {name, localPath, bytes: stat.size, modifiedAt: stat.mtime.toISOString(), status, identity,
    connectionName: info?.connectionName, remotePath: info?.remotePath, completedAt: info?.completedAt};
}

export const listOptions = {
  fileOffset: z.number().int().min(0).default(0),
  fileLimit: z.number().int().min(0).max(500).default(100).describe('Set 0 for history only. Skips the file scan and returns null for file totals.'),
  fileQuery: z.string().max(500).optional().describe('Case-insensitive substring of relative file path. Does not filter history or cleanup.'),
  sortBy: z.enum(['newest', 'oldest', 'largest']).default('newest'),
  historyOffset: z.number().int().min(0).default(0), historyLimit: z.number().int().min(0).max(200).default(20),
};
const listSchema = z.object(listOptions);
export function listTransfers(options: z.input<typeof listSchema> = {}) {
  const {fileOffset, fileLimit, fileQuery, sortBy, historyOffset, historyLimit} = listSchema.parse(options);
  const dir = metadata('history'), logs = events(dir);
  const history = logs.slice(historyOffset, historyOffset + historyLimit)
    .map(name => readJson(path.join(dir, name))).filter(Boolean);
  const common = {root: transferRoot(), historyCount: logs.length, history};
  if (!fileLimit) return {...common, totalFiles: null, totalBytes: null, matchedFiles: null, files: []};
  const all = inventory();
  const query = fileQuery?.trim().toLowerCase();
  const matched = query ? all.filter(f => f.name.toLowerCase().includes(query)) : all;
  matched.sort(sortBy === 'largest' ? (a,b) => b.stat.size - a.stat.size || newest(a,b)
    : sortBy === 'oldest' ? (a,b) => newest(b,a) : newest);
  const receipts = metadata('receipts');
  const files = matched.slice(fileOffset, fileOffset + fileLimit).map(item => {
    const {identity, ...entry} = describeFile(receipts, item);
    return entry;
  });
  return {...common, totalFiles: all.length, totalBytes: all.reduce((sum, f) => sum + f.stat.size, 0),
    matchedFiles: matched.length, files};
}

export const cleanupOptions = {
  maxAgeDays: z.number().min(0).max(36500).optional(),
  maxTotalBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  dryRun: z.boolean().default(true),
  expectedPreview: z.string().regex(/^[a-f0-9]{64}$/).optional(),
};
const cleanupSchema = z.object(cleanupOptions);
export function cleanupTransfers(options: z.input<typeof cleanupSchema> = {}) {
  const {maxAgeDays, maxTotalBytes, dryRun, expectedPreview} = cleanupSchema.parse(options);
  const age = maxAgeDays ?? (maxTotalBytes === undefined ? 30 : undefined);
  const cutoff = age === undefined ? -Infinity : Date.now() - age * 86400000;
  const dir = metadata('receipts');
  const files = inventory().sort(newest).reverse().map(item => describeFile(dir, item));
  let remaining = files.reduce((sum, f) => sum + f.bytes, 0);
  const selected = files.filter(f => {
    if (f.status !== 'managed') return false;
    if (Date.parse(f.modifiedAt) <= cutoff || (maxTotalBytes !== undefined && remaining > maxTotalBytes)) {
      remaining -= f.bytes;
      return true;
    }
    return false;
  });
  const previewId = hash(JSON.stringify([transferRoot(), age, maxTotalBytes, selected]));
  const candidates = selected.map(f => ({name: f.name, bytes: f.bytes}));
  const result = {dryRun, previewId, candidates, reclaimableBytes: selected.reduce((sum, f) => sum + f.bytes, 0),
    protectedCount: files.filter(f => f.status !== 'managed').length, deleted: [] as string[],
    skipped: [] as string[], freedBytes: 0};
  if (dryRun) return result;
  if (previewId !== expectedPreview) throw new Error('请先预览清理范围，候选文件有变化时需重新预览');
  for (const entry of selected) {
    const file = entry.localPath;
    try {
      const stat = fs.lstatSync(file);
      if (occupied(file) || !stat.isFile() || stat.nlink !== 1 || fs.realpathSync(file) !== file ||
        marker(stat) !== entry.identity || readJson(receipt(dir, file))?.identity !== entry.identity) {
        result.skipped.push(entry.name);
        continue;
      }
      fs.unlinkSync(file);
      result.deleted.push(entry.name);
      result.freedBytes += entry.bytes;
      try { fs.unlinkSync(receipt(dir, file)); } catch { /* stale receipts cannot authorize a replacement */ }
    } catch { result.skipped.push(entry.name); }
  }
  return result;
}
