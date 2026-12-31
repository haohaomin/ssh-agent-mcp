import picomatch from 'picomatch';
import type { TransferOptions } from './local-transfer.js';
import { ToolError, toToolError } from '../utils/tool-error.js';

export type FilePair = { local: string; remote: string };

export function directorySettings(options: TransferOptions) {
  const concurrency = options.concurrency ?? 4;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) {
    throw new ToolError('COMMAND_VALIDATION_FAILED', 'Directory concurrency must be between 1 and 8');
  }
  const patterns = (options.exclude ?? []).map(pattern => picomatch.makeRe(pattern, {dot:true, nonegate:true}));
  let excluded = 0;
  function skip(relative: string, basename: string) {
    if (!patterns.some(re => re.test(relative) || re.test(basename))) return false;
    excluded++;
    return true;
  }
  return {concurrency, skip, get excluded() { return excluded; }};
}

/** One shared channel. Stop scheduling on the first failure and drain the
 * in-flight work before releasing the channel or reporting the final count. */
export async function transferDirectoryFiles(
  files: FilePair[], concurrency: number, direction: 'upload' | 'download',
  transfer: (file: FilePair) => Promise<unknown>,
) {
  let next = 0, completed = 0;
  let failure: {file: FilePair; error: ToolError} | undefined;
  async function worker() {
    while (!failure && next < files.length) {
      const file = files[next++];
      try {
        await transfer(file);
        completed++;
      } catch (error) {
        failure ??= { file, error: toToolError(error, 'SFTP_ERROR') };
      }
    }
  }
  await Promise.all(Array.from({length:Math.min(concurrency, files.length)}, worker));
  if (failure) {
    const {file, error} = failure;
    const operation = direction === 'upload' ? 'Uploaded' : 'Downloaded';
    const source = direction === 'upload' ? file.local : file.remote;
    throw new ToolError(error.code, `${operation} ${completed} of ${files.length} files. Failed on ${source}: ${error.message}`, error.retriable);
  }
}
