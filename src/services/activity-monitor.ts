import { createHash } from 'node:crypto';
import path from 'node:path';
import type { SSHConnectionManager } from './ssh-connection-manager.js';
import { DurableSessions, stateDirectory } from './durable-sessions.js';
import { ActivityLog, type ActivityRecord } from './activity-log.js';
import { MAX_JOB_PROBES } from '../utils/remote-jobs.js';

/** Follows remote work independently of whether the MCP client polls for its result. */
export class ActivityMonitor {
  readonly log: ActivityLog;
  private sessions: DurableSessions;
  private timer: NodeJS.Timeout;
  private busy = false;
  private closed = false;
  private idleJobs = new Set<string>();
  constructor(private manager: SSHConnectionManager, token?: string) {
    this.sessions = new DurableSessions(manager);
    const identity = manager.getAllServerInfos().map(({ name, host, port, username }) => ({ name, host, port, username })).sort((a, b) => a.name.localeCompare(b.name));
    const scope = createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 20);
    this.log = new ActivityLog(path.join(stateDirectory(), `activity-${scope}.json`), () => {
      const secrets = token ? [token] : [];
      const collect = (config: any) => {
        for (const key of ['password', 'passphrase', 'privateKey', 'proxy', 'socksProxy']) if (config[key]) secrets.push(config[key]);
        for (const hop of config.jumpHosts || []) collect(hop);
      };
      for (const info of manager.getAllServerInfos()) collect(manager.getConfig(info.name));
      return secrets;
    });
    this.timer = setInterval(() => void this.poll(), 1000); this.timer.unref();
  }
  observe(id: string, operation: string, args: any, result: any) {
    const raw = result?.content?.filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n') ?? result;
    if (operation === 'ssh_job_start') {
      const jobId = typeof raw === 'string' ? /jobId: (job-[\w-]+)/.exec(raw)?.[1] : raw?.jobId;
      if (jobId) this.log.update(id, { jobId, jobState: 'running', status: 'running', finishedAt: undefined }, true);
    }
    if (['ssh_session_start', 'ssh_session_ensure', 'ssh_session_write', 'web_sessions_start', 'web_session_write'].includes(operation)) {
      const name = args.sessionName;
      if (typeof name !== 'string') return;
      const sessionInstance = this.sessions.instanceIdentity(name);
      const previous = this.log.list().filter(r => r.operation === 'session_output' && r.sessionName === name && r.status === 'running');
      if (previous.some(r => r.sessionInstance === sessionInstance)) return;
      for (const record of previous) this.endReplacedSession(record.id);

      const connectionName = this.sessions.connectionName(name);
      const recordId = this.log.start('session_output', 'monitor', { sessionName: name }, connectionName);
      this.log.update(recordId, { sessionInstance }, true);
    }
  }
  private endReplacedSession(id: string) {
    this.log.update(id, { status: 'interrupted', result: '会话实例已更换或无法确认，已停止旧实例的输出跟踪。', finishedAt: new Date().toISOString() }, true);
  }

  private connected(key: string) {
    return !this.manager.isManuallyDisconnected(key) &&
      this.manager.getAllServerInfos().some(server => server.name === key && server.connected);
  }

  private async runChecks(checks: (() => Promise<void>)[]) {
    let next = 0;
    await Promise.all(Array.from({length:Math.min(4,checks.length)}, async () => {
      while (next < checks.length && !this.closed) await checks[next++]();
    }));
  }

  private async poll() {
    if (this.busy || this.closed) return;
    this.busy = true;
    try {
      const groups = new Map<string, (ActivityRecord & {jobId:string; jobOutputBytes:number})[]>();
      const checks: (() => Promise<void>)[] = [];
      const changed: ActivityRecord[] = [];
      // Keep busy jobs and terminal output on the normal path so they do not
      // wait behind a slow idle probe. Only group previously quiet jobs.
      for (const record of this.log.list()) {
        if (record.status !== 'running' || (!record.jobId && record.operation !== 'session_output')) continue;
        const {jobId,jobOutputBytes} = record;
        if (!jobId || jobOutputBytes === undefined || !this.idleJobs.has(record.id)) {
          checks.push(() => this.pollRecord(record));
          continue;
        }
        const key = record.connectionName || this.manager.getDefaultConnectionName();
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key)!.push({...record,jobId,jobOutputBytes});
      }
      this.idleJobs.clear();
      for (const [key,records] of groups) {
        for (let i=0; i<records.length; i+=MAX_JOB_PROBES) {
          const items = records.slice(i,i+MAX_JOB_PROBES);
          if (items.length===1) {
            checks.push(() => this.pollRecord(items[0]));
            continue;
          }
          checks.push(async () => {
            if (!this.connected(key)) return;
            try {
              const idle = await this.manager.unchangedJobs(items.map(r => ({jobId:r.jobId,totalBytes:r.jobOutputBytes})),key);
              items.forEach((item,index) => {
                if (idle.has(index)) this.idleJobs.add(item.id);
                else changed.push(item);
              });
            } catch {
              // A failed probe cannot establish a job's completion or exit code.
              changed.push(...items);
            }
          });
        }
      }
      await this.runChecks(checks);
      if (changed.length) await this.runChecks(changed.map(record => () => this.pollRecord(record)));
    } finally { this.busy = false; }
  }

  private async pollRecord(record: ActivityRecord) {
    try {
      if (record.jobId) {
        const key = record.connectionName || this.manager.getDefaultConnectionName();
        if (!this.connected(key)) return;
        const {state, output, exitCode, totalBytes} = await this.manager.jobStatusDetailed(record.jobId, {
          tailBytes: 16384, maxBytes: 16384, previousTotalBytes: record.jobOutputBytes,
        }, record.connectionName);
        if (state === 'running' && totalBytes === record.jobOutputBytes) {
          this.idleJobs.add(record.id);
          return;
        }
        const status = state === 'running' ? 'running' : state === 'not_found' ? 'interrupted'
          : state === 'exited' && exitCode === 0 ? 'succeeded' : 'failed';
        this.log.update(record.id, { output, jobState: state, jobOutputBytes: totalBytes ?? undefined, status,
          finishedAt: status === 'running' ? undefined : new Date().toISOString() });
      } else if (record.sessionName) {
        if (!record.sessionInstance || this.sessions.instanceIdentity(record.sessionName) !== record.sessionInstance) {
          this.endReplacedSession(record.id); return;
        }
        const result = await this.sessions.read(record.sessionName, 0, 1);
        // A stop/start can replace metadata while the worker read is in flight.
        if (this.sessions.instanceIdentity(record.sessionName) !== record.sessionInstance) {
          this.endReplacedSession(record.id); return;
        }
        const transcript = this.sessions.transcript(record.sessionName, 0, 0);
        const log = this.sessions.transcript(record.sessionName, Math.max(0, transcript.totalBytes - 16384), 16384);
        this.log.update(record.id, { output: log.output || '', status: result.closed ? 'succeeded' : 'running', finishedAt: result.closed ? new Date().toISOString() : undefined });
      }
    } catch (error) {
      this.log.update(record.id, { status: 'interrupted', result: `自动跟踪中断：${(error as Error).message}。远端任务可能仍在运行，请检查连接后查询状态。`, finishedAt: new Date().toISOString() }, true);
    }
  }
  close() { this.closed = true; clearInterval(this.timer); this.log.close(); }
}
