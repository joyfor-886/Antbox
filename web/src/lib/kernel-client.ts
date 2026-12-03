/*
 * kernel-client.ts —— 页面与内核之间唯一的一层「薄传输抽象」。
 *
 * 这是本步最重要的交付，理由见 ANTBOX.md §4.2（2026-10-17 店主定案）：
 *   M0–M3 内核自带最小 Web 壳，开发态**直连** http://127.0.0.1:26791；
 *   M4 换成 AntMate 桌面宿主的 `window.antmateDesktop.invoke` 签名转发时，
 *   **换的是传输端，不是页面**。所以页面只 import 本文件的 `kernelClient`，
 *   调用签名里**不得出现 URL、端口、fetch、HMAC 密钥**等传输细节——
 *   那些只允许活在下面的 `DevHttpTransport` 里，M4 换实现时页面零改动。
 *
 * 三条形状约定（都先于内核能力实现，写死在接口上）：
 *   1. 能力名一律 `name@version` 形态（如 `toolbox.imagefix.find_edges@1`），
 *      与 Antot `cdr-workspace/desktop-bridge.ts` 的 `capabilityRef()` 同口径。
 *   2. 大图一律「传引用不传内联」：先 `uploadImage()` 拿 `ImageHandle`，
 *      再按 handle 调能力。A4@300dpi 单页原始 RGB 24.89MB / JPEG q90 ≈0.6–1.2MB /
 *      base64 ≈1.5MB，20 页批次内联即 30MB 量级的无谓编解码，故禁止把像素塞进 input。
 *   3. 内核未启动 / 不可达 → 返回结构化 `KernelResult`（ok:false, code:
 *      `kernel_unreachable`），**不抛异常**，让界面渲染明确的「内核没起来」态。
 *
 * 错误码沿用 ANTBOX.md §4.4 的语义子集：kernel_unreachable / capability_not_registered /
 *   weight_missing / provider_fallback / needs_review / print_blocked。
 */

// ────────────────────────────────────────────────────────────────────────────
// 1. 传输无关的结果信封（照 Antot desktop-bridge.ts 的 BridgeResult 形态）
// ────────────────────────────────────────────────────────────────────────────

export type KernelErrorCode =
  | 'kernel_unreachable'
  | 'capability_not_registered'
  | 'weight_missing'
  | 'provider_fallback'
  | 'needs_review'
  | 'print_blocked'
  | 'bad_request'
  | 'upstream_error'
  | 'unknown';

export type KernelFailure = {
  code: KernelErrorCode | string;
  message: string;
  /** 该失败重试是否有意义（网络类可重试；权重缺失重试无用）。 */
  retryable: boolean;
};

export type KernelResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: KernelFailure };

/**
 * §14.1：技术性失败（不可达 / 程序内部 / 未知）换成通用人话再上屏；
 * 内核给出的业务说明（缺什么、该放哪、怎么修）本身已是人话，原样保留。
 * 原始 `failure.message` 仍在对象上，技术详情折叠区可以展开。
 * 页面专属措辞（如「这一页需要人工确认四个角」）留在各工作区层，不进这里。
 */
export function displayFailure(failure: KernelFailure): string {
  const code = String(failure.code).toLowerCase()
  if (code === "kernel_unreachable") return "本地处理服务没有响应，请确认工具箱已启动后再试"
  if (code === "internal" || code === "unknown" || code === "upstream_error") {
    return "本地处理服务出了点问题，请稍后重试"
  }
  return failure.message
}

/** 能力引用：`name@version`，例如 `toolbox.imagefix.find_edges@1`。 */
export type KernelCapabilityRef = string;

// ────────────────────────────────────────────────────────────────────────────
// 2. 图像「传引用」的句柄类型 —— 两步式：先 upload 拿 handle，再按 handle 调能力
// ────────────────────────────────────────────────────────────────────────────

export type ImageHandle = {
  /** 内核返回的不透明句柄 id；后续能力调用只带这个 id，不带像素。 */
  id: string;
  /** 供队列显示的回显（内核可回填）：小尺寸预览 dataURL 或本地 objectURL。 */
  previewUrl?: string;
  bytes?: number;
  mime?: string;
  width?: number;
  height?: number;
};

export type UploadImageOptions = {
  /** 业务模块，内核据此选权重/校验（idphoto | imagefix | batch | print）。 */
  module?: 'idphoto' | 'imagefix' | 'batch' | 'print';
  signal?: AbortSignal;
};

// ────────────────────────────────────────────────────────────────────────────
// 3. GET /api/status 的应答形状（对齐 kernel/shared/inference.py:status()）
//    字段名照内核 CLI 渲染用的键（module / weight / ready / optional / path / put_it_at）
// ────────────────────────────────────────────────────────────────────────────

export type KernelProviderPlan = {
  prefer: string;
  /** gpu / cpu / none —— 档位词，非具体 EP。 */
  tier: string;
  providers: string[];
  available?: string[];
  requested?: string[];
  /** 是否发生了降级（如点名 GPU 但没有、回落 CPU）。合同要求「降级不许静默」。 */
  fell_back: boolean;
  reasons: string[];
  backend: string;
  backend_version?: string | null;
};

export type KernelWeightRow = {
  module: string;
  weight: string;
  ready: boolean;
  optional: boolean;
  path?: string | null;
  /** 「缺哪个该放哪儿」的人话提示位置（内核给，UI 不猜路径）。 */
  put_it_at?: string[];
  why?: string;
};

export type KernelStatusReport = {
  ok: boolean;
  /** 内核自检无故障**且**必装权重齐全（缺件不算故障但也不算齐活；旧内核无此字段）。 */
  ready?: boolean;
  kernel: { version: string; python?: string; frozen?: boolean };
  weights: KernelWeightRow[];
  /** inference.status().plan —— provider 探测与降级说明。 */
  inference?: { plan?: KernelProviderPlan };
  /** 缺权重的子集（内核 convenience 字段，可能不存在）。 */
  missing?: KernelWeightRow[];
};

// ── 本地模型库（BYOM）───────────────────────────────────────────────────────
// 内核只回元数据/安装态；权重由用户从模型页下载后在本机安装。
export type ModelFileInfo = {
  name: string;
  bytes?: number | null;
  actualBytes?: number | null;
  sha256?: string | null;
  present?: boolean;
};

export type ModelEntry = {
  id: string;
  name: string;
  task: 'upscale' | 'face-restore' | string;
  runtime: 'onnx' | 'custom' | string;
  scale?: number;
  license?: string;
  licenseNote?: string;
  commercialUse?: 'allowed' | 'unknown' | 'forbidden' | string;
  sourceUrl?: string;
  mirrorUrl?: string;
  adapter?: string;
  inputSize?: [number, number] | number[] | null;
  sourceNote?: string;
  licenseConfirmedAt?: number | null;
  notes?: string;
  warning?: string;
  files: ModelFileInfo[];
  installable?: boolean;
  recommended?: boolean;
  installed?: boolean;
  installedState?: 'ready' | 'broken' | 'missing' | string;
  installedAt?: number | null;
  installedFiles?: ModelFileInfo[];
  custom?: boolean;
};

export type InstalledModel = ModelEntry & {
  status: 'ready' | 'broken';
  bytes?: number;
  dir?: string;
  licenseNote?: string;
};

export type ModelsReport = {
  catalog: ModelEntry[];
  installedAll: InstalledModel[];
  installed: InstalledModel[];
  root: string;
  maxUploadMb: number;
  catalogError?: string | null;
  policy?: { hostWeights?: boolean; userInstalled?: boolean; hashChecked?: boolean };
};

// ────────────────────────────────────────────────────────────────────────────
// 4. 传输层接口：这是 M4 唯一会被替换的东西。页面永远看不到它。
// ────────────────────────────────────────────────────────────────────────────

export type TransportKind = 'dev-http' | 'antmate-host';

export interface KernelTransport {
  readonly kind: TransportKind;
  getStatus(signal?: AbortSignal): Promise<KernelResult<KernelStatusReport>>;
  invoke<TResponse>(
    capability: KernelCapabilityRef,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<KernelResult<TResponse>>;
  uploadImage(source: Blob, opts?: UploadImageOptions): Promise<KernelResult<ImageHandle>>;
  /** 一键清场的内核一半：物理删除全部暂存对象（含未过期的 900s 句柄）。 */
  purgeStaging(): Promise<KernelResult<{ purged: unknown }>>;
  listModels(signal?: AbortSignal): Promise<KernelResult<ModelsReport>>;
  installModel(form: FormData, signal?: AbortSignal): Promise<KernelResult<InstalledModel>>;
  removeModel(id: string, signal?: AbortSignal): Promise<KernelResult<{ removed: string }>>;
}

// ────────────────────────────────────────────────────────────────────────────
// 5. 宿主（M4）契约的窄类型视图 —— 与 Antot cdr-workspace/desktop-bridge.ts 同形态。
//    桌面宿主在页面上注入 window.antmateDesktop；届时换掉的只是 selectTransport()
//    返回的实现，kernelClient 的对外方法签名一个字都不动。
// ────────────────────────────────────────────────────────────────────────────

type HostInvokeResult =
  | { ok: true; data: unknown }
  | { ok: false; error: { code: string; message: string; retryable?: boolean } };

interface AntMateDesktopBridge {
  /** 宿主按 `name@version` 广播并转发能力；URL/端口/密钥都在宿主进程里，页面零持有。 */
  invoke(capability: KernelCapabilityRef, input: unknown): Promise<HostInvokeResult>;
  status?(): Promise<HostInvokeResult>;
}

declare global {
  interface Window {
    antmateDesktop?: AntMateDesktopBridge;
  }
}

// ────────────────────────────────────────────────────────────────────────────
// 6. 开发态实现：直连 http://127.0.0.1:26791
//    ⚠ URL / 端口 / fetch 只在本节出现；调用方签名里看不到它们。
// ────────────────────────────────────────────────────────────────────────────

/**
 * 内核监听地址。ANTBOX.md 已核实端口 26791 不撞宿主 26789；
 * 开发态可用 VITE_KERNEL_ORIGIN 覆盖（联调/换机用），默认仍是本机直连。
 *
 * 覆盖值**必须是回环地址**：产品路径禁止外发请求（§2.7）。没有这道闸，
 * 一次 `VITE_KERNEL_ORIGIN=https://…` 的构建就能把试卷图和任务 JSON 全部发到外部，
 * 而界面上看不出来。非回环一律回退默认并留一条告警。
 */
const DEFAULT_KERNEL_ORIGIN = 'http://127.0.0.1:26791';

function resolveKernelOrigin(raw: string | undefined): string {
  const value = (raw ?? '').trim().replace(/\/$/, '');
  if (!value) return DEFAULT_KERNEL_ORIGIN;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    const loopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
    if ((url.protocol === 'http:' || url.protocol === 'https:') && loopback) return url.origin;
  } catch {
    // 解析失败同样回退，不把畸形值拼进 URL
  }
  console.warn('[kernel] VITE_KERNEL_ORIGIN 不是回环地址，已回退默认：', value);
  return DEFAULT_KERNEL_ORIGIN;
}

const KERNEL_ORIGIN: string = resolveKernelOrigin(import.meta.env?.VITE_KERNEL_ORIGIN as string | undefined);

/** 按句柄取回产物的绝对地址（内核 `GET /api/staged/<sha256>`）。 */
export function kernelStagedUrl(handleId: string): string {
  return `${KERNEL_ORIGIN}/api/staged/${encodeURIComponent(handleId)}`;
}

/**
 * 句柄存活探测（最近批次恢复用）。两个内核特性决定了不能简单用 HEAD 或 res.ok：
 *   - 未实现 HEAD，会回 501；
 *   - 句柄失效这类错误也回 HTTP 200，只是带 `X-Anttoolbox-Error` 头和 JSON 信封。
 * 所以用 GET 拿到响应头后立即中止 body，按错误头/JSON 信封判死。
 */
export async function probeStagedHandle(handleId: string): Promise<boolean> {
  const controller = new AbortController();
  try {
    const res = await fetch(kernelStagedUrl(handleId), { method: 'GET', signal: controller.signal });
    return res.ok
      && !res.headers.get('X-Anttoolbox-Error')
      && !(res.headers.get('Content-Type') ?? '').includes('application/json');
  } catch {
    return false;
  } finally {
    controller.abort();
  }
}

/**
 * 开发态端点约定（内核已实现，路由见 kernel/api/server.py）。
 * 路径与 M4 宿主转发口径对齐（AntMate 宿主 `invoke` 打 `POST /api/v1/tasks`），
 * 换传输端时内核无需改路由。
 *   - GET  /api/status      → 内核版本 / 权重就绪 / provider 降级（合同 §4.3）
 *   - POST /api/v1/tasks    → body { capability, input }，单请求单能力、无状态（合同 §4.2）
 *   - POST /api/images      → multipart "file"，返回 { id, ...ImageHandle }（传引用第一步）
 */
const DEV_STATUS_PATH = '/api/status';
const DEV_TASK_PATH = '/api/v1/tasks';
const DEV_UPLOAD_PATH = '/api/images';
const DEV_STAGING_PURGE_PATH = '/api/staging/purge';
const DEV_MODELS_PATH = '/api/models';
const DEV_MODEL_INSTALL_PATH = '/api/models/install';
const DEV_MODEL_REMOVE_PATH = '/api/models/remove';

// 本地模型推理/上传可能比普通能力慢；超时只用于「内核卡死」，不用于网络不可达。
const DEV_TIMEOUT_MS = 120000;
// 单个模型上限 512MiB：慢盘 + SHA256 + onnx 结构校验可能远超普通调用。
// 沿用 120s 会让前端先报超时、内核仍在写盘，形成「界面失败、实际装好」的假失败。
const MODEL_INSTALL_TIMEOUT_MS = 600000;

function isAbortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: string }).name === 'AbortError';
}

/** 把任意 fetch/JSON 异常收敛成结构化结果；网络不可达单独归一为 kernel_unreachable。 */
function classifyError(err: unknown, httpStatus?: number): KernelFailure {
  if (httpStatus !== undefined && httpStatus !== 0) {
    return {
      code: httpStatus >= 500 ? 'upstream_error' : 'bad_request',
      message: `内核应答 HTTP ${httpStatus}`,
      retryable: httpStatus >= 500,
    };
  }
  if (isAbortError(err)) {
    return { code: 'kernel_unreachable', message: `请求超时（>${DEV_TIMEOUT_MS}ms）：${KERNEL_ORIGIN} 无响应`, retryable: true };
  }
  // fetch 抛 TypeError = DNS/拒连/CORS —— 一律视为「内核没起来 / 不可达」
  return {
    code: 'kernel_unreachable',
    message: `连不上本机内核（${KERNEL_ORIGIN}）：${err instanceof Error ? err.message : String(err)}。` +
      ' 请重启工具箱；如果仍连不上，请查看应用日志。',
    retryable: true,
  };
}

/**
 * 非 2xx 里其实也带着 `KernelError` 信封（`errors.fail()` 把 code/message 写进 body）。
 * 只报「内核应答 HTTP 400」等于把"为什么被拒"扔掉：装错模型文件的人看不到"大小不对、
 * 需要 120041674 字节"就永远没法自助修正。body 不是 JSON（反代 502 页等）时才回落到状态码。
 */
async function readHttpFailure(res: Response): Promise<KernelFailure | null> {
  try {
    const body = (await res.json()) as { error?: Partial<KernelFailure> }
    const message = body?.error?.message
    if (typeof message === 'string' && message.trim()) {
      return {
        code: body.error?.code ?? 'bad_request',
        message: message.trim(),
        retryable: typeof body.error?.retryable === 'boolean'
          ? body.error.retryable
          : res.status >= 500,
      }
    }
  } catch {
    // 读不出信封就按状态码归一，别把一次失败升级成未捕获异常
  }
  return null
}

class DevHttpTransport implements KernelTransport {
  readonly kind = 'dev-http' as const;

  private async requestJson<T>(
    path: string,
    init: RequestInit,
    signal?: AbortSignal,
    timeoutMs = DEV_TIMEOUT_MS,
  ): Promise<KernelResult<T>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onOuterAbort = () => controller.abort();
    signal?.addEventListener('abort', onOuterAbort);
    try {
      const res = await fetch(`${KERNEL_ORIGIN}${path}`, {
        ...init,
        signal: controller.signal,
      });
      if (!res.ok) {
        return { ok: false, error: (await readHttpFailure(res)) ?? classifyError(undefined, res.status) };
      }
      const body = (await res.json()) as KernelResult<T> | T;
      // 只有「带 data 或 error 的 ok 信封」才当信封；裸报告（如 /api/status 的
      // {ok:true, kernel, weights, inference}，见 kernel/cli/__main__.py:36）里的
      // ok 只是状态字段，不能被误判成信封——否则会把整份报告当 {ok,data:undefined} 丢掉。
      const isEnvelope =
        !!body && typeof body === 'object' &&
        typeof (body as { ok?: unknown }).ok === 'boolean' &&
        ('data' in body || 'error' in body);
      if (isEnvelope) {
        return body as KernelResult<T>;
      }
      return { ok: true, data: body as T };
    } catch (err) {
      // 外层主动取消（用户点了取消）不是「不可达」。
      if (signal?.aborted) {
        return { ok: false, error: { code: 'unknown', message: '调用已取消', retryable: false } };
      }
      return { ok: false, error: classifyError(err) };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onOuterAbort);
    }
  }

  getStatus(signal?: AbortSignal): Promise<KernelResult<KernelStatusReport>> {
    return this.requestJson<KernelStatusReport>(
      DEV_STATUS_PATH,
      { method: 'GET', headers: { Accept: 'application/json' } },
      signal,
    );
  }

  invoke<TResponse>(
    capability: KernelCapabilityRef,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<KernelResult<TResponse>> {
    return this.requestJson<TResponse>(
      DEV_TASK_PATH,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ capability, input }),
      },
      signal,
    );
  }

  uploadImage(source: Blob, opts?: UploadImageOptions): Promise<KernelResult<ImageHandle>> {
    const form = new FormData();
    form.append('file', source);
    if (opts?.module) form.append('module', opts.module);
    return this.requestJson<ImageHandle>(DEV_UPLOAD_PATH, { method: 'POST', body: form }, opts?.signal);
  }

  purgeStaging(): Promise<KernelResult<{ purged: unknown }>> {
    return this.requestJson<{ purged: unknown }>(
      DEV_STAGING_PURGE_PATH,
      { method: 'POST', headers: { Accept: 'application/json' } },
    );
  }

  listModels(signal?: AbortSignal): Promise<KernelResult<ModelsReport>> {
    return this.requestJson<ModelsReport>(
      DEV_MODELS_PATH,
      { method: 'GET', headers: { Accept: 'application/json' } },
      signal,
    );
  }

  installModel(form: FormData, signal?: AbortSignal): Promise<KernelResult<InstalledModel>> {
    return this.requestJson<InstalledModel>(
      DEV_MODEL_INSTALL_PATH,
      { method: 'POST', body: form },
      signal,
      MODEL_INSTALL_TIMEOUT_MS,
    );
  }

  removeModel(id: string, signal?: AbortSignal): Promise<KernelResult<{ removed: string }>> {
    return this.requestJson<{ removed: string }>(
      DEV_MODEL_REMOVE_PATH,
      { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ id }) },
      signal,
    );
  }
}

// ────────────────────────────────────────────────────────────────────────────
// 7. 宿主实现（M4）：把方法转发给 window.antmateDesktop.invoke，页面同样看不到 URL
//    今天它只在宿主注入 window.antmateDesktop 时才选中；浏览器直开时永远走 DevHttp。
// ────────────────────────────────────────────────────────────────────────────

class AntMateHostTransport implements KernelTransport {
  readonly kind = 'antmate-host' as const;

  constructor(private readonly bridge: AntMateDesktopBridge) {}

  private mapResult<T>(host: HostInvokeResult): KernelResult<T> {
    if (host.ok) return { ok: true, data: host.data as T };
    return { ok: false, error: { code: host.error.code, message: host.error.message, retryable: host.error.retryable ?? false } };
  }

  async getStatus(signal?: AbortSignal): Promise<KernelResult<KernelStatusReport>> {
    if (this.bridge.status) {
      return this.mapResult<KernelStatusReport>(await this.bridge.status());
    }
    // 宿主转发内核 status 能力（待 M4 内核登记 toolbox.kernel.status@1）
    return this.invoke<KernelStatusReport>('toolbox.kernel.status@1', {}, signal);
  }

  invoke<TResponse>(
    capability: KernelCapabilityRef,
    input: unknown,
    _signal?: AbortSignal,
  ): Promise<KernelResult<TResponse>> {
    // 取消在宿主侧由 handle 管理；接口保留 signal 位不阻塞签名统一。
    return this.bridge.invoke(capability, input).then((r) => this.mapResult<TResponse>(r));
  }

  uploadImage(source: Blob, opts?: UploadImageOptions): Promise<KernelResult<ImageHandle>> {
    // 宿主签名转发：把字节交给宿主进程落地后换 handle，页面仍不持有 URL/密钥。
    // 待 M4 宿主提供 toolbox.image.upload@1（或直接 bridge.upload）。
    return this.invoke<ImageHandle>(
      'toolbox.image.upload@1',
      { module: opts?.module, size: source.size },
      opts?.signal,
    );
  }

  private unsupported<T>(message: string): Promise<KernelResult<T>> {
    return Promise.resolve({
      ok: false,
      error: { code: 'capability_not_registered', message, retryable: false },
    });
  }

  purgeStaging(): Promise<KernelResult<{ purged: unknown }>> {
    return this.invoke<{ purged: unknown }>('toolbox.staging.purge@1', {});
  }

  listModels(): Promise<KernelResult<ModelsReport>> {
    return this.unsupported('宿主模式暂未接入本地模型库；开发态请直连内核。');
  }

  installModel(): Promise<KernelResult<InstalledModel>> {
    return this.unsupported('宿主模式暂未接入模型安装；开发态请直连内核。');
  }

  removeModel(): Promise<KernelResult<{ removed: string }>> {
    return this.unsupported('宿主模式暂未接入模型库；开发态请直连内核。');
  }
}

// ────────────────────────────────────────────────────────────────────────────
// 8. 传输选择：宿主在场用宿主，否则开发态直连。这是 M4「换传输端」唯一的改动面。
// ────────────────────────────────────────────────────────────────────────────

export function selectTransport(): KernelTransport {
  if (typeof window !== 'undefined' && window.antmateDesktop) {
    return new AntMateHostTransport(window.antmateDesktop);
  }
  return new DevHttpTransport();
}

/** 供界面标明当前跑在哪条传输上（开发态直连 / 宿主转发 / 宿主开发桩）。 */
export function currentTransportKind(): TransportKind {
  return selectTransport().kind;
}

/**
 * 人读的传输标签。端点/端口字符串只在本文件（传输层）出现，页面不自己拼 URL ——
 * 见 §4.2「换传输端不换页面」。开发态这里回显直连地址，M4 换宿主转发后自动变文案。
 */
export function transportLabel(): string {
  return currentTransportKind() === 'dev-http'
    ? `开发态 · 直连内核 ${KERNEL_ORIGIN}`
    : '宿主转发 · window.antmateDesktop（M4）';
}

// ────────────────────────────────────────────────────────────────────────────
// 9. 对外门面：页面只 import 这个。方法签名里没有任何传输细节。
// ────────────────────────────────────────────────────────────────────────────

export const kernelClient = {
  /** 内核状态（版本 / 权重就绪 / provider 降级）。M-1 出口条件之一。 */
  getStatus(signal?: AbortSignal): Promise<KernelResult<KernelStatusReport>> {
    return selectTransport().getStatus(signal);
  },

  /**
   * 调一条能力。capability 用 `name@version` 形态；大图请传 handle.id，不传内联像素。
   *   await kernelClient.invoke('toolbox.imagefix.find_edges@1', { image: handle.id })
   */
  invoke<TResponse = unknown>(
    capability: KernelCapabilityRef,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<KernelResult<TResponse>> {
    return selectTransport().invoke<TResponse>(capability, input, signal);
  },

  /**
   * 传引用第一步：把图片交给内核，换回 `ImageHandle`。
   * 注意：内核的 POST /api/images 端点尚未实现（kernel/api 现为空壳），
   * 届时前这里会拿到 kernel_unreachable / capability_not_registered —— 页面按
   * 结构化失败处理即可，接口形状先定死，避免 M0 真实现时改调用方。
   */
  uploadImage(source: Blob, opts?: UploadImageOptions): Promise<KernelResult<ImageHandle>> {
    return selectTransport().uploadImage(source, opts);
  },

  /** 「一键清空今日客户文件」的内核侧动作；调用方还要自行 revoke 队列 objectUrl。 */
  purgeStaging(): Promise<KernelResult<{ purged: unknown }>> {
    return selectTransport().purgeStaging();
  },

  /** 本地模型库：只回元数据/安装态，权重由用户自己安装。 */
  listModels(signal?: AbortSignal): Promise<KernelResult<ModelsReport>> {
    return selectTransport().listModels(signal);
  },

  installModel(form: FormData, signal?: AbortSignal): Promise<KernelResult<InstalledModel>> {
    return selectTransport().installModel(form, signal);
  },

  removeModel(id: string, signal?: AbortSignal): Promise<KernelResult<{ removed: string }>> {
    return selectTransport().removeModel(id, signal);
  },

  /** 上传并调能力的便捷两步式封装：先拿 handle，再把 handle.id 放进 input.image。 */
  async invokeWithImage<TResponse>(
    capability: KernelCapabilityRef,
    image: Blob,
    extraInput: Record<string, unknown> = {},
    opts?: UploadImageOptions,
  ): Promise<KernelResult<TResponse>> {
    const uploaded = await selectTransport().uploadImage(image, opts);
    if (!uploaded.ok) return uploaded;
    return selectTransport().invoke<TResponse>(capability, {
      image: uploaded.data.id,
      ...extraInput,
    });
  },
};

export type KernelClient = typeof kernelClient;
