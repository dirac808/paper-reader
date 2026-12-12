import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as os from 'os';
import * as path from 'path';
import { URL } from 'url';
import * as vscode from 'vscode';

// 本客户端面向 MinerU >= 4.x 的异步 Tasks API：
//   POST /v1/tasks                       -> 202 { task_id, files[].upload{url,headers} }
//   PUT  {upload.url}                    -> 2xx（原始字节）
//   GET  /v1/tasks/{task_id}             -> 200 { files[].status, files[].result_url, progress }
//   GET  {files[].result_url}            -> ZIP（markdown.md + middle_json.json + images/）
//
// 旧的 MinerU <4 协议（POST /tasks + status_url/result_url 轮询）已不受支持。

const EXPECTED_PROTOCOL_VERSION = 4;
const MAX_JSON_RESPONSE_BYTES = 2 * 1024 * 1024;
const HEALTH_TIMEOUT_MS = 15 * 1000;
const REQUEST_TIMEOUT_MS = 2 * 60 * 1000;
const STATUS_TIMEOUT_MS = 2 * 60 * 1000;
const RESULT_TIMEOUT_MS = 10 * 60 * 1000;
// 冷启动（加载小模型 + vLLM）可能超过一分钟，整体预算放宽到一小时。
const TASK_TIMEOUT_MS = 60 * 60 * 1000;
const POLL_INTERVAL_MS = 1500;

type JsonObject = { [key: string]: unknown };

export type RemoteMinerUHealth = {
  version: string;
  protocolVersion: number;
  queuedTasks: number;
  processingTasks: number;
};

export type RemoteMinerUOptions = {
  apiUrl: string;
  backend: string;
  effort: string;
  method: string;
  lang: string;
  formula: boolean;
  table: boolean;
  imageAnalysis: boolean;
  /** MinerU 4.x 解析档位：flash / basic / standard / advanced。 */
  tier?: string;
};

type HttpResponse = {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
};

type TaskSubmission = {
  taskId: string;
  fileId: string;
  uploadUrl: URL;
  uploadHeaders: { [key: string]: string };
};

type YauzlEntry = {
  fileName: string;
};

type YauzlZipFile = {
  readEntry(): void;
  openReadStream(
    entry: YauzlEntry,
    callback: (error: Error | null, stream?: NodeJS.ReadableStream) => void
  ): void;
  close(): void;
  on(event: 'entry', listener: (entry: YauzlEntry) => void): void;
  on(event: 'end' | 'close', listener: () => void): void;
  on(event: 'error', listener: (error: Error) => void): void;
};

type YauzlModule = {
  open(
    filePath: string,
    options: { lazyEntries: boolean },
    callback: (error: Error | null, zipFile?: YauzlZipFile) => void
  ): void;
};

const yauzl = require('yauzl') as YauzlModule;

function cancellationError(): Error {
  return new Error('Paper Reader operation was cancelled.');
}

function normalizeApiUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('MinerU API URL is empty.');
  }
  const url = new URL(trimmed.endsWith('/') ? trimmed : `${trimmed}/`);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('MinerU API URL must use http:// or https://.');
  }
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  return url;
}

function endpoint(baseUrl: URL, relativePath: string): URL {
  return new URL(relativePath.replace(/^\//, ''), baseUrl);
}

function resolveServerUrl(baseUrl: URL, value: unknown, label: string): URL {
  if (typeof value !== 'string' || !value) {
    throw new Error(`MinerU API response is missing ${label}.`);
  }
  const resolved = new URL(value, baseUrl);
  if (resolved.origin !== baseUrl.origin) {
    throw new Error(`MinerU API returned a cross-origin ${label}.`);
  }
  return resolved;
}

function requestModule(url: URL): typeof http | typeof https {
  return url.protocol === 'https:' ? https : http;
}

function parseJson(response: HttpResponse, label: string): JsonObject {
  let parsed: unknown;
  try {
    parsed = JSON.parse(response.body.toString('utf8'));
  } catch {
    throw new Error(`${label} returned invalid JSON.`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label} returned an invalid response object.`);
  }
  return parsed as JsonObject;
}

function responseDetail(response: HttpResponse): string {
  const text = response.body.toString('utf8').trim();
  if (!text) {
    return `HTTP ${response.statusCode}`;
  }
  try {
    const parsed = JSON.parse(text) as JsonObject;
    const error = parsed.error;
    if (error && typeof error === 'object') {
      const detail = error as JsonObject;
      const code = typeof detail.code === 'string' ? detail.code : '';
      const message = typeof detail.message === 'string' ? detail.message : '';
      if (code || message) {
        return `HTTP ${response.statusCode}: ${[code, message]
          .filter(Boolean)
          .join(' - ')}`;
      }
    }
    const legacy = parsed.detail || parsed.message;
    return `HTTP ${response.statusCode}: ${
      typeof legacy === 'string' ? legacy : text
    }`;
  } catch {
    return `HTTP ${response.statusCode}: ${text}`;
  }
}

function requestBuffer(
  url: URL,
  method: string,
  timeoutMs: number,
  cancellation?: vscode.CancellationToken
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    if (cancellation?.isCancellationRequested) {
      reject(cancellationError());
      return;
    }

    let settled = false;
    const cancellationState: { subscription?: vscode.Disposable } = {};
    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      cancellationState.subscription?.dispose();
      action();
    };
    const request = requestModule(url).request(
      url,
      { method, headers: { Accept: 'application/json' } },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_JSON_RESPONSE_BYTES) {
            request.destroy(
              new Error('MinerU API JSON response exceeded the size limit.')
            );
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () =>
          finish(() =>
            resolve({
              statusCode: response.statusCode || 0,
              headers: response.headers,
              body: Buffer.concat(chunks),
            })
          )
        );
      }
    );
    request.setTimeout(timeoutMs, () =>
      request.destroy(new Error(`MinerU API request timed out: ${url}`))
    );
    request.on('error', (error) => finish(() => reject(error)));
    cancellationState.subscription = cancellation?.onCancellationRequested(() =>
      request.destroy(cancellationError())
    );
    request.end();
  });
}

function postJson(
  url: URL,
  payload: JsonObject,
  timeoutMs: number,
  cancellation?: vscode.CancellationToken
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    if (cancellation?.isCancellationRequested) {
      reject(cancellationError());
      return;
    }
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    let settled = false;
    const cancellationState: { subscription?: vscode.Disposable } = {};
    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      cancellationState.subscription?.dispose();
      action();
    };
    const request = requestModule(url).request(
      url,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'Content-Length': String(body.length),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_JSON_RESPONSE_BYTES) {
            request.destroy(
              new Error('MinerU API JSON response exceeded the size limit.')
            );
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () =>
          finish(() =>
            resolve({
              statusCode: response.statusCode || 0,
              headers: response.headers,
              body: Buffer.concat(chunks),
            })
          )
        );
      }
    );
    request.setTimeout(timeoutMs, () =>
      request.destroy(new Error(`MinerU task creation timed out: ${url}`))
    );
    request.on('error', (error) => finish(() => reject(error)));
    cancellationState.subscription = cancellation?.onCancellationRequested(() =>
      request.destroy(cancellationError())
    );
    request.end(body);
  });
}

function uploadFile(
  submission: TaskSubmission,
  pdfPath: string,
  cancellation?: vscode.CancellationToken
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (cancellation?.isCancellationRequested) {
      reject(cancellationError());
      return;
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(pdfPath);
    } catch (error) {
      reject(error);
      return;
    }
    const headers: { [key: string]: string } = {
      ...submission.uploadHeaders,
      'Content-Type': 'application/pdf',
      'Content-Length': String(stat.size),
    };
    let settled = false;
    const cancellationState: { subscription?: vscode.Disposable } = {};
    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      cancellationState.subscription?.dispose();
      action();
    };
    const url = submission.uploadUrl;
    const request = requestModule(url).request(
      url,
      { method: 'PUT', headers },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          const status = response.statusCode || 0;
          if (status >= 200 && status < 300) {
            finish(() => resolve());
            return;
          }
          finish(() =>
            reject(
              new Error(
                responseDetail({
                  statusCode: status,
                  headers: response.headers,
                  body: Buffer.concat(chunks),
                })
              )
            )
          );
        });
      }
    );
    request.setTimeout(REQUEST_TIMEOUT_MS, () =>
      request.destroy(new Error('Timed out uploading PDF to MinerU API.'))
    );
    request.on('error', (error) => finish(() => reject(error)));
    cancellationState.subscription = cancellation?.onCancellationRequested(() =>
      request.destroy(cancellationError())
    );
    const input = fs.createReadStream(pdfPath);
    input.on('error', (error) => request.destroy(error));
    input.pipe(request);
  });
}

function delay(
  ms: number,
  cancellation?: vscode.CancellationToken
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (cancellation?.isCancellationRequested) {
      reject(cancellationError());
      return;
    }
    const cancellationState: { subscription?: vscode.Disposable } = {};
    const timer = setTimeout(() => {
      cancellationState.subscription?.dispose();
      resolve();
    }, ms);
    cancellationState.subscription = cancellation?.onCancellationRequested(() => {
      clearTimeout(timer);
      reject(cancellationError());
    });
  });
}

function pickTier(options: RemoteMinerUOptions): string {
  const explicit = (options.tier || '').trim().toLowerCase();
  if (
    explicit === 'flash' ||
    explicit === 'basic' ||
    explicit === 'standard' ||
    explicit === 'advanced'
  ) {
    return explicit;
  }
  // 兼容旧配置：effort=high 视为 standard，其余按 basic。
  return (options.effort || '').toLowerCase() === 'high' ? 'standard' : 'basic';
}

async function createTask(
  baseUrl: URL,
  pdfPath: string,
  options: RemoteMinerUOptions,
  cancellation?: vscode.CancellationToken
): Promise<TaskSubmission> {
  const batch = await createTaskForPaths(
    baseUrl,
    [pdfPath],
    options,
    cancellation
  );
  return batch[0];
}

/**
 * 一次任务提交多个 PDF。MinerU 4.x 的 /v1/tasks 支持 1–100 个文件，
 * 批量走同一个任务可以只付一次模型加载成本。
 */
async function createTaskForPaths(
  baseUrl: URL,
  pdfPaths: string[],
  options: RemoteMinerUOptions,
  cancellation?: vscode.CancellationToken
): Promise<TaskSubmission[]> {
  if (!pdfPaths.length) {
    throw new Error('No PDF files were provided for MinerU parsing.');
  }
  if (pdfPaths.length > 100) {
    throw new Error('MinerU accepts at most 100 files per task.');
  }
  const entries: JsonObject[] = [];
  for (const pdfPath of pdfPaths) {
    // eslint-disable-next-line no-await-in-loop
    const stat = await fs.promises.stat(pdfPath);
    entries.push({ file_name: path.basename(pdfPath), bytes: stat.size });
  }
  const payload: JsonObject = {
    files: entries,
    tier: pickTier(options),
    ocr_mode: 'auto',
    output_formats: ['default'],
  };
  const response = await postJson(
    endpoint(baseUrl, 'v1/tasks'),
    payload,
    REQUEST_TIMEOUT_MS,
    cancellation
  );
  if (response.statusCode !== 202) {
    throw new Error(responseDetail(response));
  }
  const parsed = parseJson(response, 'MinerU task creation');
  const taskId = parsed.task_id;
  if (typeof taskId !== 'string' || !taskId) {
    throw new Error('MinerU API response is missing task_id.');
  }
  const files = parsed.files;
  if (!Array.isArray(files) || files.length !== pdfPaths.length) {
    throw new Error(
      'MinerU API returned a file list that does not match the request.'
    );
  }
  const submissions: TaskSubmission[] = [];
  for (let index = 0; index < files.length; index += 1) {
    const entry = files[index] as JsonObject;
    const fileId = typeof entry.file_id === 'string' ? entry.file_id : '';
    const upload = entry.upload as JsonObject | undefined;
    if (!fileId || !upload || typeof upload !== 'object') {
      throw new Error(
        'MinerU API did not return an upload target for every file. ' +
          'This usually means the server already had the file cached; retry the request.'
      );
    }
    const uploadUrl = resolveServerUrl(baseUrl, upload.url, 'upload.url');
    const headers: { [key: string]: string } = {};
    const rawHeaders = upload.headers;
    if (rawHeaders && typeof rawHeaders === 'object') {
      for (const [name, value] of Object.entries(rawHeaders as JsonObject)) {
        if (typeof value === 'string') {
          headers[name] = value;
        }
      }
    }
    submissions.push({ taskId, fileId, uploadUrl, uploadHeaders: headers });
  }
  return submissions;
}

async function waitForTask(
  baseUrl: URL,
  taskId: string,
  fileId: string,
  onProgress?: (message: string) => void,
  cancellation?: vscode.CancellationToken
): Promise<URL> {
  const deadline = Date.now() + TASK_TIMEOUT_MS;
  let lastMessage = '';
  const detailUrl = endpoint(
    baseUrl,
    `v1/tasks/${encodeURIComponent(taskId)}`
  );
  while (Date.now() < deadline) {
    const response = await requestBuffer(
      detailUrl,
      'GET',
      STATUS_TIMEOUT_MS,
      cancellation
    );
    if (response.statusCode !== 200) {
      throw new Error(
        `Unable to query MinerU task ${taskId}: ${responseDetail(response)}`
      );
    }
    const payload = parseJson(response, 'MinerU task status');
    const files = payload.files;
    if (!Array.isArray(files) || !files.length) {
      throw new Error('MinerU task status is missing files[].');
    }
    const target =
      (files.find((entry) => (entry as JsonObject).file_id === fileId) as
        | JsonObject
        | undefined) || (files[0] as JsonObject);
    const status = String(target.status || '');
    if (status === 'completed') {
      if (typeof target.result_url !== 'string' || !target.result_url) {
        throw new Error('MinerU task completed without result_url.');
      }
      return resolveServerUrl(baseUrl, target.result_url, 'result_url');
    }
    if (status === 'failed') {
      const error = target.error as JsonObject | undefined;
      const message =
        error && typeof error.message === 'string'
          ? error.message
          : 'unknown server error';
      throw new Error(`MinerU task failed: ${message}`);
    }
    if (status === 'canceled') {
      throw new Error('MinerU task was canceled on the server.');
    }
    const progress = payload.progress as JsonObject | undefined;
    const completed =
      progress && typeof progress.completed === 'number'
        ? progress.completed
        : 0;
    const message =
      status === 'waiting-file'
        ? 'MinerU 正在接收文件'
        : status === 'pending'
          ? 'MinerU 排队中（等待 GPU 资源）'
          : status === 'running'
            ? 'MinerU 正在 GPU 上解析文档'
            : `MinerU 状态：${status}`;
    if (message !== lastMessage) {
      lastMessage = message;
      if (completed > 0) {
        onProgress?.(`${message}（已完成 ${completed}）`);
      } else {
        onProgress?.(message);
      }
    }
    await delay(POLL_INTERVAL_MS, cancellation);
  }
  throw new Error(
    'Timed out waiting for the remote MinerU task after 60 minutes.'
  );
}

function safeArchiveTarget(root: string, entryName: string): string {  const normalized = entryName.replace(/\\/g, '/');
  if (
    !normalized ||
    normalized.startsWith('/') ||
    /^[A-Za-z]:/.test(normalized) ||
    normalized.split('/').includes('..')
  ) {
    throw new Error(`Unsafe path in MinerU result archive: ${entryName}`);
  }
  const target = path.resolve(root, normalized);
  const relative = path.relative(root, target);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Unsafe path in MinerU result archive: ${entryName}`);
  }
  return target;
}

function extractZip(zipPath: string, outputDirectory: string): Promise<void> {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (openError, zipFile) => {
      if (openError || !zipFile) {
        reject(openError || new Error('Unable to open MinerU result archive.'));
        return;
      }
      let settled = false;
      const finish = (action: () => void): void => {
        if (settled) return;
        settled = true;
        zipFile.close();
        action();
      };
      zipFile.on('error', (error) => finish(() => reject(error)));
      zipFile.on('end', () => finish(resolve));
      zipFile.on('entry', (entry) => {
        let target: string;
        try {
          target = safeArchiveTarget(outputDirectory, entry.fileName);
        } catch (error) {
          finish(() => reject(error));
          return;
        }
        if (entry.fileName.endsWith('/')) {
          fs.promises
            .mkdir(target, { recursive: true })
            .then(() => zipFile.readEntry())
            .catch((error) => finish(() => reject(error)));
          return;
        }
        fs.promises
          .mkdir(path.dirname(target), { recursive: true })
          .then(() =>
            zipFile.openReadStream(entry, (streamError, stream) => {
              if (streamError || !stream) {
                finish(() =>
                  reject(
                    streamError || new Error('Unable to read MinerU ZIP entry.')
                  )
                );
                return;
              }
              const output = fs.createWriteStream(target, { flags: 'wx' });
              stream.on('error', (error) => output.destroy(error));
              output.on('error', (error) => finish(() => reject(error)));
              output.on('finish', () => zipFile.readEntry());
              stream.pipe(output);
            })
          )
          .catch((error) => finish(() => reject(error)));
      });
      zipFile.readEntry();
    });
  });
}

function downloadResult(
  url: URL,
  targetPath: string,
  cancellation?: vscode.CancellationToken
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (cancellation?.isCancellationRequested) {
      reject(cancellationError());
      return;
    }
    let settled = false;
    let output: fs.WriteStream | undefined;
    const cancellationState: { subscription?: vscode.Disposable } = {};
    const finish = (action: () => void, removePartial = false): void => {
      if (settled) return;
      settled = true;
      cancellationState.subscription?.dispose();
      if (removePartial) {
        output?.destroy();
        fs.promises.unlink(targetPath).catch(() => undefined);
      }
      action();
    };
    const request = requestModule(url).get(
      url,
      { headers: { Accept: 'application/zip' } },
      (response) => {
        if (response.statusCode !== 200) {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('end', () =>
            finish(
              () =>
                reject(
                  new Error(
                    responseDetail({
                      statusCode: response.statusCode || 0,
                      headers: response.headers,
                      body: Buffer.concat(chunks),
                    })
                  )
                ),
              true
            )
          );
          return;
        }
        output = fs.createWriteStream(targetPath);
        output.on('error', (error) => finish(() => reject(error), true));
        output.on('finish', () => finish(() => resolve()));
        response.pipe(output);
      }
    );
    request.setTimeout(RESULT_TIMEOUT_MS, () =>
      request.destroy(new Error('Timed out downloading MinerU result.'))
    );
    request.on('error', (error) => finish(() => reject(error), true));
    cancellationState.subscription = cancellation?.onCancellationRequested(() =>
      request.destroy(cancellationError())
    );
  });
}

export async function checkRemoteMinerU(
  rawApiUrl: string
): Promise<RemoteMinerUHealth> {
  const baseUrl = normalizeApiUrl(rawApiUrl);
  const response = await requestBuffer(
    endpoint(baseUrl, 'v1/tiers'),
    'GET',
    HEALTH_TIMEOUT_MS
  );
  if (response.statusCode !== 200) {
    throw new Error(
      `MinerU 4.x API not detected at ${baseUrl.toString()}（需要 /v1/tiers）：` +
        responseDetail(response)
    );
  }
  const payload = parseJson(response, 'MinerU tiers');
  const version =
    typeof payload.version === 'string' && payload.version
      ? payload.version
      : '4.x';
  return {
    version,
    protocolVersion: EXPECTED_PROTOCOL_VERSION,
    queuedTasks: 0,
    processingTasks: 0,
  };
}

export async function runRemoteMinerU(
  pdfPath: string,
  outputDirectory: string,
  options: RemoteMinerUOptions,
  onProgress?: (message: string) => void,
  cancellation?: vscode.CancellationToken
): Promise<void> {
  const baseUrl = normalizeApiUrl(options.apiUrl);
  const health = await checkRemoteMinerU(options.apiUrl);
  onProgress?.(`已连接 MinerU ${health.version}（档位 ${pickTier(options)}）`);

  const submission = await createTask(baseUrl, pdfPath, options, cancellation);
  onProgress?.('正在上传 PDF 到 MinerU');
  await uploadFile(submission, pdfPath, cancellation);
  const resultUrl = await waitForTask(
    baseUrl,
    submission.taskId,
    submission.fileId,
    onProgress,
    cancellation
  );

  const tempRoot = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), 'paper-reader-mineru-result-')
  );
  const zipPath = path.join(tempRoot, 'result.zip');
  try {
    onProgress?.('正在下载 MinerU 解析结果');
    await downloadResult(resultUrl, zipPath, cancellation);
    onProgress?.('正在解压解析结果');
    await extractZip(zipPath, outputDirectory);
  } finally {
    // @types/node 里没有 fs.promises.rm，用 rmdir 递归清理临时目录。
    await fs.promises
      .rmdir(tempRoot, { recursive: true })
      .catch(() => undefined);
  }
}

type BatchFileOutcome = {
  fileId: string;
  resultUrl?: string;
  error?: string;
};

async function waitForBatch(
  baseUrl: URL,
  taskId: string,
  fileIds: string[],
  onProgress?: (message: string) => void,
  cancellation?: vscode.CancellationToken
): Promise<Map<string, BatchFileOutcome>> {
  const deadline = Date.now() + TASK_TIMEOUT_MS;
  const outcomes = new Map<string, BatchFileOutcome>();
  const detailUrl = endpoint(baseUrl, `v1/tasks/${encodeURIComponent(taskId)}`);
  let lastMessage = '';
  const total = fileIds.length;

  while (Date.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop
    const response = await requestBuffer(
      detailUrl,
      'GET',
      STATUS_TIMEOUT_MS,
      cancellation
    );
    if (response.statusCode !== 200) {
      throw new Error(
        `Unable to query MinerU task ${taskId}: ${responseDetail(response)}`
      );
    }
    const payload = parseJson(response, 'MinerU task status');
    const files = payload.files;
    if (!Array.isArray(files) || !files.length) {
      throw new Error('MinerU task status is missing files[].');
    }
    let completed = 0;
    let failed = 0;
    for (const raw of files) {
      const entry = raw as JsonObject;
      const fileId = String(entry.file_id || '');
      if (!fileIds.includes(fileId)) {
        continue;
      }
      const status = String(entry.status || '');
      if (status === 'completed') {
        completed += 1;
        if (typeof entry.result_url === 'string' && entry.result_url) {
          outcomes.set(fileId, { fileId, resultUrl: entry.result_url });
        } else {
          outcomes.set(fileId, {
            fileId,
            error: 'MinerU completed the file without a result_url.',
          });
        }
      } else if (status === 'failed' || status === 'canceled') {
        failed += 1;
        const error = entry.error as JsonObject | undefined;
        const message =
          error && typeof error.message === 'string'
            ? error.message
            : status === 'canceled'
              ? 'Task was canceled on the server.'
              : 'unknown server error';
        outcomes.set(fileId, { fileId, error: message });
      }
    }
    if (completed + failed >= total) {
      return outcomes;
    }
    const message = `MinerU 解析中：已完成 ${completed}/${total}，失败 ${failed}`;
    if (message !== lastMessage) {
      lastMessage = message;
      onProgress?.(message);
    }
    // eslint-disable-next-line no-await-in-loop
    await delay(POLL_INTERVAL_MS, cancellation);
  }
  throw new Error(
    'Timed out waiting for the remote MinerU batch after 60 minutes.'
  );
}

export type RemoteMinerUBatchResult = {
  pdfPath: string;
  outputDirectory?: string;
  error?: string;
};

/**
 * 一次任务批量解析多个 PDF：一次模型加载，N 个文件并行解析。
 * 每个文件的结果解压到 outputRoot 下独立目录，调用方负责挑选 markdown。
 */
export async function runRemoteMinerUBatch(
  pdfPaths: string[],
  outputRoot: string,
  options: RemoteMinerUOptions,
  onProgress?: (message: string) => void,
  cancellation?: vscode.CancellationToken
): Promise<RemoteMinerUBatchResult[]> {
  const baseUrl = normalizeApiUrl(options.apiUrl);
  const health = await checkRemoteMinerU(options.apiUrl);
  onProgress?.(
    `已连接 MinerU ${health.version}（档位 ${pickTier(options)}），共 ${pdfPaths.length} 个文件`
  );

  const submissions = await createTaskForPaths(
    baseUrl,
    pdfPaths,
    options,
    cancellation
  );
  for (let index = 0; index < submissions.length; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await uploadFile(submissions[index], pdfPaths[index], cancellation);
    onProgress?.(`已上传 ${index + 1}/${submissions.length}`);
  }

  const outcomes = await waitForBatch(
    baseUrl,
    submissions[0].taskId,
    submissions.map((entry) => entry.fileId),
    onProgress,
    cancellation
  );

  await fs.promises.mkdir(outputRoot, { recursive: true });
  const results: RemoteMinerUBatchResult[] = [];
  for (let index = 0; index < pdfPaths.length; index += 1) {
    const pdfPath = pdfPaths[index];
    const outcome = outcomes.get(submissions[index].fileId);
    if (!outcome || outcome.error || !outcome.resultUrl) {
      results.push({
        pdfPath,
        error: outcome?.error || 'MinerU did not return a result for this file.',
      });
      continue;
    }
    const stem = path.basename(pdfPath, path.extname(pdfPath));
    const targetDirectory = path.join(
      outputRoot,
      `${stem}-${index + 1}`.replace(/[\\/:*?"<>|]/g, '_')
    );
    await fs.promises.mkdir(targetDirectory, { recursive: true });
    const zipPath = path.join(targetDirectory, 'result.zip');
    try {
      onProgress?.(`正在下载 ${index + 1}/${pdfPaths.length} 的结果`);
      // eslint-disable-next-line no-await-in-loop
      const resultUrl = resolveServerUrl(
        baseUrl,
        outcome.resultUrl,
        'result_url'
      );
      // eslint-disable-next-line no-await-in-loop
      await downloadResult(resultUrl, zipPath, cancellation);
      // eslint-disable-next-line no-await-in-loop
      await extractZip(zipPath, targetDirectory);
      results.push({ pdfPath, outputDirectory: targetDirectory });
    } catch (error) {
      results.push({
        pdfPath,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      // eslint-disable-next-line no-await-in-loop
      await fs.promises.unlink(zipPath).catch(() => undefined);
    }
  }
  return results;
}

/** 仅供单元测试使用的内部函数出口。 */
export const testingHooks = {
  normalizeApiUrl,
  safeArchiveTarget,
};
