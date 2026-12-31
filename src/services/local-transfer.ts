import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { SFTPWrapper, Stats } from 'ssh2';
import type { SSHConnectionManager } from './ssh-connection-manager.js';
import { ToolError } from '../utils/tool-error.js';

export type VerifiedFile = {
  transferId: string; resumedBytes: number; bytes: number; sha256: string; verified: true;
  cleanupPending?: string;
};
export type DirectoryStats = {concurrency: number; excluded: number; skipped: number};
export type TransferOptions = {
  concurrency?: number;
  exclude?: string[];
  onDirectory?: (stats: DirectoryStats) => void;
  overwrite?: boolean; verifySha256?: boolean; resumable?: boolean; transferId?: string;
  onFile?: (local: string, remote: string, verified?: VerifiedFile) => void;
};

// A check followed by rename would race another download to the same name.
export async function publishDownload(temporary: string, target: string, overwrite = false) {
  if (overwrite) return fs.promises.rename(temporary, target);
  try {
    await fs.promises.link(temporary, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new ToolError('LOCAL_FILE_EXISTS', 'Destination exists. Choose another localPath or set overwrite=true.');
    }
    throw error;
  }
  await fs.promises.unlink(temporary);
}

function remoteStat(sftp: SFTPWrapper, file: string) {
  return new Promise<Stats>((resolve, reject) => sftp.lstat(file, (e, s) => e ? reject(e) : resolve(s)));
}

function remoteOperation(run: (done: (error?: Error | null) => void) => void) {
  return new Promise<void>((resolve, reject) => run(e => e ? reject(e) : resolve()));
}

async function digest(input: NodeJS.ReadableStream, signal: AbortSignal, full?: ReturnType<typeof createHash>) {
  const hash = createHash('sha256');
  let bytes = 0;
  await pipeline(input, new Writable({
    write(chunk, _enc, done) {
      bytes += chunk.length;
      hash.update(chunk);
      full?.update(chunk);
      done();
    },
  }), { signal });
  return { bytes, sha256: hash.digest('hex') };
}

const active = new Set<string>();

/** Verified single-file transfer. Never append to the final target. The opaque
 * partial name binds a retry to its direction, endpoints and both paths. */
export async function checkedTransfer(
  manager: SSHConnectionManager, sftp: SFTPWrapper, direction: 'upload' | 'download',
  local: string, remote: string, name: string | undefined, options: TransferOptions,
  budget: (size?: number) => number,
): Promise<VerifiedFile> {
  const config = manager.getConfig(name);
  const upload = direction === 'upload';
  const id = options.transferId ?? randomUUID();
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) {
    throw new ToolError('COMMAND_VALIDATION_FAILED', 'Invalid transferId');
  }
  const key = JSON.stringify([name, config.host, config.port, config.username, direction, local, remote]);
  const binding = createHash('sha256').update(key).digest('hex').slice(0, 24);
  const leaf = `.ssh-mcp-part-${id}-${binding}`;
  const temp = upload ? path.posix.join(path.posix.dirname(remote), leaf) : path.join(path.dirname(local), leaf);
  const lock = upload ? JSON.stringify([name, remote]) : local;
  if (active.has(lock)) throw new ToolError('RESOURCE_BUSY', 'Another verified transfer to this destination is active');
  active.add(lock);
  const resumable = !!(options.resumable || options.transferId);
  let created = false;
  let published = false;
  const controller = new AbortController();
  const { signal } = controller;
  const deadline = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => {
      reject(new ToolError('OPERATION_TIMEOUT', 'Verified transfer timed out'));
      try { sftp.end(); } catch { /* the caller also closes the channel */ }
    }, {once: true});
  });
  let timer = setTimeout(() => controller.abort(), budget());
  const sourceStat = () => upload ? fs.promises.lstat(local) : remoteStat(sftp, remote);
  const source = (range: { start: number; end?: number }) => upload
    ? fs.createReadStream(local, range) : sftp.createReadStream(remote, range);
  const readPartial = () => upload ? sftp.createReadStream(temp) : fs.createReadStream(temp);
  const removePartial = () => upload ? remoteOperation(done => sftp.unlink(temp, done)) : fs.promises.unlink(temp);
  async function copy(): Promise<VerifiedFile> {
    const before = await sourceStat();
    if (!before.isFile() || !Number.isSafeInteger(before.size) || before.size < 0) {
      throw new Error('Verification and resume require one regular file with a known size');
    }
    signal.throwIfAborted();
    // Extend the initial metadata deadline for the copy and read-back.
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), budget(before.size * 2));
    if (upload) {
      manager.validateRemotePath(temp, name);
    } else {
      manager.validateLocalPath(temp, name, 'write');
    }
    const full = createHash('sha256');
    let resumedBytes = 0;
    if (options.transferId) {
      const partial = upload ? await remoteStat(sftp, temp) : await fs.promises.lstat(temp);
      if (!partial.isFile() || partial.size > before.size || ('nlink' in partial && partial.nlink !== 1)) {
        throw new Error('Invalid partial file');
      }
      created = true;
      resumedBytes = partial.size;
      if (resumedBytes) {
        const prefix = await digest(source({start: 0, end: resumedBytes - 1}), signal, full);
        const previous = await digest(readPartial(), signal);
        if (prefix.bytes !== resumedBytes || prefix.sha256 !== previous.sha256) {
          throw new Error('Partial file differs from source. Start a new transfer.');
        }
      }
    }
    signal.throwIfAborted();
    const flags: 'r+' | 'wx' = options.transferId ? 'r+' : 'wx';
    const write = { flags, start: resumedBytes, mode: 0o600 };
    const output = upload ? sftp.createWriteStream(temp, write) : fs.createWriteStream(temp, write);
    output.once('open', () => { created = true; });
    let bytes = resumedBytes;
    await pipeline(source({start: resumedBytes}), new Transform({
      transform(chunk, _enc, done) {
        bytes += chunk.length;
        if (bytes > before.size) return done(new Error('Source grew during transfer'));
        full.update(chunk);
        done(null, chunk);
      },
    }), output, { signal });
    created = true;
    const sha256 = full.digest('hex');
    const checked = await digest(readPartial(), signal);
    const after = await sourceStat();
    if (bytes !== before.size || after.size !== bytes || Number(after.mtime) !== Number(before.mtime)) {
      throw new Error('Source changed during transfer');
    }
    if (checked.bytes !== bytes || checked.sha256 !== sha256) throw new Error('Destination SHA-256 verification failed');
    signal.throwIfAborted();
    if (manager.getConfig(name) !== config) throw new Error('Configuration changed during transfer');
    const result: VerifiedFile = {transferId: id, resumedBytes, bytes, sha256, verified: true};
    if (!upload) {
      await publishDownload(temp, local, options.overwrite);
    } else if (options.overwrite) {
      await remoteOperation(done => sftp.ext_openssh_rename(temp, remote, done));
    } else {
      await remoteOperation(done => sftp.ext_openssh_hardlink(temp, remote, done));
      published = true;
      try { await removePartial(); } catch { result.cleanupPending = temp; }
    }
    published = true;
    return result;
  }
  try {
    return await Promise.race([copy(), deadline]);
  } catch (error) {
    if (created && !resumable && !published && !signal.aborted) {
      try { await removePartial(); created = false; } catch { /* report the remaining path */ }
    }
    const failure = new ToolError(signal.aborted ? 'OPERATION_TIMEOUT' : error instanceof ToolError ? error.code : 'SFTP_ERROR',
      signal.aborted ? 'Verified transfer timed out. Check destination before retrying.' : (error as Error).message);
    throw Object.assign(failure, { transferId: id, localPath: local, temporaryPath: created ? temp : null,
      resumable: resumable && created && !published, published: published || 'unknown' });
  } finally {
    clearTimeout(timer);
    active.delete(lock);
  }
}
