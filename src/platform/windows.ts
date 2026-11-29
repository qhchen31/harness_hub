import { spawn } from 'node:child_process';
import { Duplex } from 'node:stream';
import koffi from 'koffi';

const kernel = koffi.load('kernel32.dll');
const advapi = koffi.load('advapi32.dll');
export const closeHandle = kernel.func('int CloseHandle(void *handle)');
export const lastError = kernel.func('uint32_t GetLastError()');
const currentProcess = kernel.func('void *GetCurrentProcess()');
const localFree = kernel.func('void *LocalFree(void *memory)');
const openToken = advapi.func('int OpenProcessToken(void *process, uint32_t access, _Out_ void **token)');
const tokenInfo = advapi.func('int GetTokenInformation(void *token, uint32_t infoClass, void *buffer, uint32_t capacity, _Out_ uint32_t *size)');
const sidToString = advapi.func('int ConvertSidToStringSidW(void *sid, _Out_ void **text)');
const makeDescriptor = advapi.func('int ConvertStringSecurityDescriptorToSecurityDescriptorW(str16 ddl, uint32_t revision, _Out_ void **descriptor, void *size)');
const setFileSecurity = advapi.func('int SetFileSecurityW(str16 name, uint32_t information, void *descriptor)');
const createMutex = kernel.func('void *CreateMutexW(void *security, int owner, str16 name)');
const releaseMutex = kernel.func('int ReleaseMutex(void *mutex)');
const createPipe = kernel.func('void *CreateNamedPipeW(str16 name, uint32_t openMode, uint32_t pipeMode, uint32_t maxInstances, uint32_t outSize, uint32_t inSize, uint32_t timeout, void *security)');
const openFile = kernel.func('void *CreateFileW(str16 name, uint32_t access, uint32_t share, void *security, uint32_t disposition, uint32_t flags, void *templateFile)');
const connectPipe = kernel.func('int ConnectNamedPipe(void *pipe, void *overlapped)');
const getClientPid = kernel.func('int GetNamedPipeClientProcessId(void *pipe, _Out_ uint32_t *pid)');
const readFile = kernel.func('int ReadFile(void *handle, void *data, uint32_t length, void *read, void *overlapped)');
const writeFile = kernel.func('int WriteFile(void *handle, void *data, uint32_t length, void *written, void *overlapped)');
const createEvent = kernel.func('void *CreateEventW(void *security, int manualReset, int initialState, str16 name)');
const overlappedResult = kernel.func('int GetOverlappedResult(void *handle, void *overlapped, _Out_ uint32_t *transferred, int wait)');
const cancelIo = kernel.func('int CancelIoEx(void *handle, void *overlapped)');
const waitObject = kernel.func('uint32_t WaitForSingleObject(void *handle, uint32_t timeout)');

const SecurityAttributes = koffi.struct({
  length: 'uint32_t', descriptor: 'void *', inherit: 'int',
});
const Overlapped = koffi.struct({
  internal: 'uintptr_t', internalHigh: 'uintptr_t', offset: 'uint32_t', offsetHigh: 'uint32_t', event: 'void *',
});
const invalidHandle = (1n << BigInt(koffi.sizeof('void *') * 8)) - 1n;
const pending = 997;
const pipeConnected = 535;
const alreadyExists = 183;
const accessDenied = 5;

export function winError(operation: string, code = lastError()): Error {
  return new Error(`${operation} failed (Win32 ${code})`);
}

export function handleIsInvalid(handle: unknown): boolean {
  return !handle || koffi.address(handle) === invalidHandle;
}

let userSid: string | undefined;
export function currentUserSid(): string {
  if (userSid) return userSid;
  const token = [null];
  if (!openToken(currentProcess(), 8, token)) throw winError('OpenProcessToken');
  try {
    const size = [0];
    tokenInfo(token[0], 1, null, 0, size);
    if (!size[0]) throw winError('GetTokenInformation size');
    const info = Buffer.alloc(size[0]);
    if (!tokenInfo(token[0], 1, info, info.length, size)) throw winError('GetTokenInformation');
    const text = [null];
    if (!sidToString(koffi.decode(info, 'void *'), text)) throw winError('ConvertSidToStringSidW');
    try {
      userSid = koffi.decode.string16(text[0]);
      return userSid;
    } finally {
      localFree(text[0]);
    }
  } finally {
    closeHandle(token[0]);
  }
}

function withUserAcl<T>(inherit: boolean, apply: (descriptor: unknown, attributes: Buffer) => T, inheritHandle = false): T {
  const output = [null];
  const acl = `D:P(A;${inherit ? 'OICI' : ''};GA;;;${currentUserSid()})`;
  if (!makeDescriptor(acl, 1, output, null)) throw winError('ConvertStringSecurityDescriptor');
  try {
    const attributes = Buffer.alloc(koffi.sizeof(SecurityAttributes));
    koffi.encode(attributes, SecurityAttributes, {
      length: attributes.length, descriptor: output[0], inherit: inheritHandle ? 1 : 0,
    });
    return apply(output[0], attributes);
  } finally {
    localFree(output[0]);
  }
}

export function restrictRuntimeDirectory(directory: string): void {
  withUserAcl(true, (descriptor) => {
    if (!setFileSecurity(directory, 0x80000004, descriptor)) throw winError('SetFileSecurityW');
  });
}

export function spawnDetached(script: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      detached: true, stdio: 'ignore', windowsHide: true,
    });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

class PipeOperation {
  readonly block = Buffer.alloc(koffi.sizeof(Overlapped));
  readonly event = createEvent(null, 1, 0, null);
  private done = false;

  constructor(private readonly handle: unknown) {
    if (!this.event) throw winError('CreateEventW');
    koffi.encode(this.block, Overlapped, {
      internal: 0, internalHigh: 0, offset: 0, offsetHigh: 0, event: this.event,
    });
  }

  result(): number | undefined {
    const state = waitObject(this.event, 0);
    if (state === 258) return undefined;
    if (state !== 0) throw winError('WaitForSingleObject');
    const length = [0];
    const ok = overlappedResult(this.handle, this.block, length, 0);
    const error = ok ? 0 : lastError();
    this.finish();
    if (!ok) throw winError('pipe I/O', error);
    return length[0];
  }

  finish(): void {
    if (!this.done) closeHandle(this.event);
    this.done = true;
  }

  cancel(): void {
    if (this.done) return;
    cancelIo(this.handle, this.block);
    overlappedResult(this.handle, this.block, [0], 1);
    this.finish();
  }
}

export class NativePipeConnection extends Duplex {
  private readonly readBuffer = Buffer.alloc(16_384);
  private reading?: PipeOperation;
  private writing?: { operation: PipeOperation; data: Buffer; callback: (error?: Error | null) => void };

  constructor(private readonly handle: unknown, readonly clientPid: number) {
    super();
  }

  override _read(): void {
    if (this.reading || this.destroyed) return;
    try {
      const operation = new PipeOperation(this.handle);
      const ok = readFile(this.handle, this.readBuffer, this.readBuffer.length, null, operation.block);
      const error = ok ? 0 : lastError();
      if (!ok && error !== pending) {
        operation.finish();
        this.destroy();
        return;
      }
      this.reading = operation;
    } catch (error) {
      this.destroy(error as Error);
    }
  }

  override _write(data: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    const operation = new PipeOperation(this.handle);
    const ok = writeFile(this.handle, data, data.length, null, operation.block);
    const error = ok ? 0 : lastError();
    if (!ok && error !== pending) {
      operation.finish();
      callback(winError('WriteFile', error));
      return;
    }
    this.writing = { operation, data, callback };
  }

  poll(): void {
    if (this.destroyed) return;
    try {
      if (this.reading) {
        const length = this.reading.result();
        if (length !== undefined) {
          this.reading = undefined;
          if (length === 0) {
            this.destroy();
            return;
          }
          if (this.push(Buffer.from(this.readBuffer.subarray(0, length)))) this._read();
        }
      }
      if (this.writing) {
        const length = this.writing.operation.result();
        if (length !== undefined) {
          const { callback, data } = this.writing;
          this.writing = undefined;
          if (length !== data.length) callback(new Error('Incomplete pipe write'));
          else callback();
        }
      }
    } catch (error) {
      this.destroy(error as Error);
    }
  }

  override _destroy(error: Error | null, callback: (error: Error | null) => void): void {
    this.reading?.cancel();
    this.writing?.operation.cancel();
    closeHandle(this.handle);
    const writing = this.writing;
    this.writing = undefined;
    this.reading = undefined;
    writing?.callback(error ?? new Error('Pipe closed'));
    callback(error);
  }
}

type Listener = { handle: unknown; operation?: PipeOperation };

function createListener(endpoint: string, first: boolean): Listener | undefined {
  const { handle, error: createError } = withUserAcl(false, (_descriptor, attributes) => {
    const handle = createPipe(endpoint, 0x40000003 | (first ? 0x80000 : 0), 8, 255, 65_536, 65_536, 0, attributes);
    return { handle, error: lastError() };
  });
  if (handleIsInvalid(handle)) {
    if (first && createError === accessDenied) return undefined;
    throw winError('CreateNamedPipeW', createError);
  }
  const operation = new PipeOperation(handle);
  const ok = connectPipe(handle, operation.block);
  const error = ok ? 0 : lastError();
  if (ok || error === pending) return { handle, operation };
  operation.finish();
  if (error === pipeConnected) return { handle };
  closeHandle(handle);
  throw winError('ConnectNamedPipe', error);
}

export function listenExclusive(
  endpoint: string,
  onConnection: (connection: NativePipeConnection) => void,
  onError: (error: Error) => void,
): { close(): void } | undefined {
  let listener = createListener(endpoint, true);
  if (!listener) return undefined;
  const mutexName = `Local\\${endpoint.slice(endpoint.lastIndexOf('\\') + 1)}`;
  const { mutex, mutexError } = withUserAcl(false, (_descriptor, attributes) => {
    const mutex = createMutex(attributes, 1, mutexName);
    return { mutex, mutexError: lastError() };
  });
  if (!mutex || mutexError === alreadyExists) {
    listener.operation?.cancel();
    closeHandle(listener.handle);
    if (mutex) {
      closeHandle(mutex);
      return undefined;
    }
    throw winError('CreateMutexW', mutexError);
  }
  const connections = new Set<NativePipeConnection>();
  const timer = setInterval(() => {
    try {
      if (listener && (!listener.operation || listener.operation.result() !== undefined)) {
        const accepted = listener;
        listener = createListener(endpoint, false);
        const pid = [0];
        if (getClientPid(accepted.handle, pid)) {
          const connection = new NativePipeConnection(accepted.handle, pid[0]);
          connections.add(connection);
          connection.on('error', () => connection.destroy());
          connection.once('close', () => connections.delete(connection));
          onConnection(connection);
        } else {
          closeHandle(accepted.handle);
        }
      }
      for (const connection of connections) connection.poll();
    } catch (error) {
      onError(error as Error);
    }
  }, 15);
  return {
    close() {
      clearInterval(timer);
      listener?.operation?.cancel();
      if (listener) closeHandle(listener.handle);
      for (const connection of connections) connection.destroy();
      releaseMutex(mutex);
      closeHandle(mutex);
    },
  };
}

export function openChildStdio(endpoint: string, childReads: boolean): {
  stream: NativePipeConnection;
  childHandle: unknown;
} {
  const server = withUserAcl(false, (_descriptor, attributes) => {
    const handle = createPipe(endpoint, 0x40080003, 8, 1, 32_768, 32_768, 0, attributes);
    if (handleIsInvalid(handle)) throw winError('CreateNamedPipeW for child stdio');
    return handle;
  });
  try {
    const childHandle = withUserAcl(false, (_descriptor, attributes) => {
      const handle = openFile(endpoint, childReads ? 0x80000000 : 0x40000000, 0, attributes, 3, 0, null);
      if (handleIsInvalid(handle)) throw winError('CreateFileW for child stdio');
      return handle;
    }, true);
    return { stream: new NativePipeConnection(server, 0), childHandle };
  } catch (error) {
    closeHandle(server);
    throw error;
  }
}
