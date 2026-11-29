import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import koffi from 'koffi';
import { closeHandle, openChildStdio, winError, type NativePipeConnection } from './windows.js';

const kernel = koffi.load('kernel32.dll');
const createJob = kernel.func('void *CreateJobObjectW(void *security, str16 name)');
const setJobInformation = kernel.func('int SetInformationJobObject(void *job, int type, void *information, uint32_t length)');
const queryJobInformation = kernel.func('int QueryInformationJobObject(void *job, int type, void *information, uint32_t length, void *returnLength)');
const termination = kernel.func('int TerminateJobObject(void *job, uint32_t exitCode)');
const initializeAttributes = kernel.func('int InitializeProcThreadAttributeList(void *list, uint32_t count, uint32_t flags, _Inout_ size_t *size)');
const updateAttribute = kernel.func('int UpdateProcThreadAttribute(void *list, uint32_t flags, uintptr_t attribute, void *value, size_t size, void *previous, void *returned)');
const deleteAttributes = kernel.func('void DeleteProcThreadAttributeList(void *list)');
const createProcess = kernel.func('int CreateProcessW(str16 executable, void *commandLine, void *processSecurity, void *threadSecurity, int inherit, uint32_t flags, void *environment, str16 cwd, void *startup, void *processInfo)');
const openProcess = kernel.func('void *OpenProcess(uint32_t access, int inherit, uint32_t pid)');
const isInJob = kernel.func('int IsProcessInJob(void *process, void *job, _Out_ int *member)');
const waitObject = kernel.func('uint32_t WaitForSingleObject(void *handle, uint32_t timeout)');

const BasicLimits = koffi.struct({
  processTime: 'int64_t', jobTime: 'int64_t', flags: 'uint32_t', minimumWorkingSet: 'size_t',
  maximumWorkingSet: 'size_t', activeLimit: 'uint32_t', affinity: 'uintptr_t', priority: 'uint32_t',
  scheduling: 'uint32_t',
});
const JobLimits = koffi.struct({
  basic: BasicLimits, io: koffi.array('uint64_t', 6), processMemory: 'size_t', jobMemory: 'size_t',
  peakProcessMemory: 'size_t', peakJobMemory: 'size_t',
});
const Accounting = koffi.struct({
  userTime: 'int64_t', kernelTime: 'int64_t', periodUserTime: 'int64_t', periodKernelTime: 'int64_t',
  pageFaults: 'uint32_t', total: 'uint32_t', active: 'uint32_t', terminated: 'uint32_t',
});
const StartupInfo = koffi.struct({
  size: 'uint32_t', reserved: 'void *', desktop: 'void *', title: 'void *',
  x: 'uint32_t', y: 'uint32_t', xSize: 'uint32_t', ySize: 'uint32_t', xCount: 'uint32_t',
  yCount: 'uint32_t', fill: 'uint32_t', flags: 'uint32_t', show: 'uint16_t', reservedSize: 'uint16_t',
  reservedBytes: 'void *', stdin: 'void *', stdout: 'void *', stderr: 'void *',
});
const Startup = koffi.struct({ info: StartupInfo, attributes: 'void *' });
const ProcessInfo = koffi.struct({
  process: 'void *', thread: 'void *', pid: 'uint32_t', threadId: 'uint32_t',
});

const inheritHandlesAttribute = 0x00020002;
const jobListAttribute = 0x0002000d;
const killOnJobClose = 0x00002000;
const useStdHandles = 0x00000100;

function handles(values: unknown[]): Buffer {
  const width = koffi.sizeof('void *');
  const buffer = Buffer.alloc(values.length * width);
  values.forEach((value, index) => koffi.encode(buffer, index * width, 'void *', value));
  return buffer;
}

function quoteArgument(argument: string): string {
  return `"${argument.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

export interface ProcessOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
}

function environment(overrides: ProcessOptions['env']): Buffer {
  const values = new Map<string, string>();
  for (const [key, value] of Object.entries({ ...process.env, ...overrides })) {
    if (value !== undefined && !key.toUpperCase().startsWith('MHH_')) values.set(key.toUpperCase(), value);
  }
  values.set('MHH_WORKER', '1');
  const entries = [...values].sort(([a], [b]) => a.localeCompare(b));
  return Buffer.from(entries.map(([key, value]) => `${key}=${value}\0`).join('') + '\0', 'utf16le');
}

type ChildStream = { stream: NativePipeConnection; childHandle: unknown };

export class WindowsWorker {
  readonly stdin: NativePipeConnection;
  readonly stdout: NativePipeConnection;
  private stopped?: Promise<void>;

  constructor(
    readonly pid: number,
    private readonly job: unknown,
    private readonly processHandle: unknown,
    private readonly streams: NativePipeConnection[],
    private readonly onClose: () => void,
  ) {
    [this.stdin, this.stdout] = streams;
    for (const stream of streams) stream.on('error', () => stream.destroy());
    streams[2].resume();
  }

  poll(): void {
    for (const stream of this.streams) stream.poll();
  }

  get exited(): boolean {
    return waitObject(this.processHandle, 0) === 0;
  }

  get stopping(): boolean {
    return this.stopped !== undefined;
  }

  stop(): Promise<void> {
    this.stopped ??= this.stopOnce();
    return this.stopped;
  }

  private async stopOnce(): Promise<void> {
    try {
      if (!termination(this.job, 1)) throw winError('TerminateJobObject');
      const accounting = Buffer.alloc(koffi.sizeof(Accounting));
      const deadline = Date.now() + 3_000;
      while (true) {
        if (!queryJobInformation(this.job, 1, accounting, accounting.length, null)) {
          throw winError('QueryInformationJobObject');
        }
        if (!koffi.decode(accounting, Accounting).active) break;
        if (Date.now() >= deadline) throw new Error('Timed out waiting for the Job to empty');
        await delay(20);
      }
    } finally {
      for (const stream of this.streams) stream.destroy();
      closeHandle(this.processHandle);
      closeHandle(this.job);
      this.onClose();
    }
  }
}

export class WindowsJobs {
  private readonly workers = new Map<unknown, WindowsWorker>();
  private timer?: NodeJS.Timeout;

  classify(pid: number): 'host' | 'nested' | 'denied' {
    const peer = openProcess(0x1000, 0, pid);
    if (!peer) return 'denied';
    try {
      for (const job of this.workers.keys()) {
        const member = [0];
        if (!isInJob(peer, job, member)) return 'denied';
        if (member[0]) return 'nested';
      }
      return 'host';
    } finally {
      closeHandle(peer);
    }
  }

  spawn(executable: string, args: string[], options: ProcessOptions = {}): WindowsWorker {
    const job = createJob(null, null);
    if (!job) throw winError('CreateJobObjectW');
    const channels: ChildStream[] = [];
    let keepJob = false;
    try {
      const limits = Buffer.alloc(koffi.sizeof(JobLimits));
      limits.writeUInt32LE(killOnJobClose, koffi.offsetof(BasicLimits, 'flags'));
      if (!setJobInformation(job, 9, limits, limits.length)) throw winError('SetInformationJobObject');
      for (const childReads of [true, false, false]) {
        const pipe = `\\\\.\\pipe\\mhh-stdio-${randomUUID()}`;
        channels.push(openChildStdio(pipe, childReads));
      }
      const attributes = this.startupAttributes();
      try {
        const jobList = handles([job]);
        const stdioList = handles(channels.map((channel) => channel.childHandle));
        if (!updateAttribute(attributes, 0, jobListAttribute, jobList, jobList.length, null, null)) {
          throw winError('UpdateProcThreadAttribute Job list');
        }
        if (!updateAttribute(attributes, 0, inheritHandlesAttribute, stdioList, stdioList.length, null, null)) {
          throw winError('UpdateProcThreadAttribute handle list');
        }
        const startup = Buffer.alloc(koffi.sizeof(Startup));
        koffi.encode(startup, Startup, {
          info: {
            size: startup.length, flags: useStdHandles,
            stdin: channels[0].childHandle, stdout: channels[1].childHandle, stderr: channels[2].childHandle,
          },
          attributes,
        });
        const command = Buffer.from([executable, ...args].map(quoteArgument).join(' ') + '\0', 'utf16le');
        const processInfo = Buffer.alloc(koffi.sizeof(ProcessInfo));
        const flags = 0x08000000 | 0x00080000 | 0x00000400;
        const started = createProcess(executable, command, null, null, 1, flags, environment(options.env), options.cwd ?? null, startup, processInfo);
        // The attribute list borrows these buffers until CreateProcessW returns.
        if (!started) throw winError('CreateProcessW');
        void (jobList.length + stdioList.length);
        const information = koffi.decode(processInfo, ProcessInfo);
        closeHandle(information.thread);
        keepJob = true;
        const worker = new WindowsWorker(information.pid, job, information.process, channels.map(({ stream }) => stream), () => {
          this.workers.delete(job);
          if (!this.workers.size) {
            clearInterval(this.timer);
            this.timer = undefined;
          }
        });
        this.workers.set(job, worker);
        this.timer ??= setInterval(() => {
          for (const item of this.workers.values()) item.poll();
        }, 15);
        return worker;
      } finally {
        deleteAttributes(attributes);
      }
    } finally {
      for (const channel of channels) closeHandle(channel.childHandle);
      if (!keepJob) {
        for (const channel of channels) channel.stream.destroy();
        closeHandle(job);
      }
    }
  }

  async stopAll(): Promise<void> {
    const results = await Promise.allSettled([...this.workers.values()].map((worker) => worker.stop()));
    const failure = results.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
  }

  private startupAttributes(): Buffer {
    const size = [0];
    initializeAttributes(null, 2, 0, size);
    if (!size[0]) throw winError('InitializeProcThreadAttributeList size');
    const attributes = Buffer.alloc(Number(size[0]));
    if (!initializeAttributes(attributes, 2, 0, size)) throw winError('InitializeProcThreadAttributeList');
    return attributes;
  }
}
