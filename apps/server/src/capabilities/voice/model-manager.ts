import { createHash } from 'node:crypto';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import {
  AiloraError,
  type VoiceDownloadProgress,
  type VoiceMirrorSource,
  type VoiceModelBundleId,
  type VoiceModelBundleStatus,
} from '@ailora/protocol';
import { fetchWithSsrfGuard, type DnsLookupFn, type TransportFetchFn } from '../../vault/index.js';

const MAX_VOICE_FILE_BYTES = 512 * 1024 * 1024; // 512 MiB hard safety cap per ONNX file
const MANIFEST_FILENAME = 'manifest.json';

export interface VoiceModelFileSpec {
  readonly relativePath: string;
  readonly urls: Readonly<Record<VoiceMirrorSource, string>>;
  /** Optional pinned SHA-256 hex digest; when set, mismatch fails closed and deletes the file. */
  readonly expectedSha256?: string | undefined;
  readonly maxBytes?: number | undefined;
}

export interface VoiceModelBundleSpec {
  readonly id: VoiceModelBundleId;
  readonly role: 'vad' | 'streaming_draft' | 'final_asr';
  readonly label: string;
  readonly sizeMb: number;
  readonly required: boolean;
  readonly files: readonly VoiceModelFileSpec[];
}

/**
 * Truthful mirror metadata.
 * Note: the `'modelscope'` wire key is retained verbatim for backward compatibility with saved
 * user settings and backups while resolving to `hf-mirror.com` for HuggingFace ONNX voice bundles.
 */
export const VOICE_MIRROR_METADATA: Readonly<
  Record<
    VoiceMirrorSource,
    { readonly host: string; readonly labelZh: string; readonly labelEn: string }
  >
> = {
  modelscope: {
    host: 'hf-mirror.com',
    labelZh: '国内镜像 (hf-mirror)',
    labelEn: 'China Mirror (hf-mirror)',
  },
  huggingface: {
    host: 'huggingface.co',
    labelZh: 'HuggingFace 官方',
    labelEn: 'HuggingFace Official',
  },
};

// Wire key `'modelscope'` intentionally preserved for backward compatibility; URLs fetch from hf-mirror.com.
export const DEFAULT_VOICE_MODEL_BUNDLES: readonly VoiceModelBundleSpec[] = [
  {
    id: 'silero-vad',
    role: 'vad',
    label: 'Silero VAD v5',
    sizeMb: 2,
    required: true,
    files: [
      {
        relativePath: 'silero_vad.onnx',
        urls: {
          modelscope: 'https://hf-mirror.com/csukuangfj/vad/resolve/main/silero_vad.onnx',
          huggingface: 'https://huggingface.co/csukuangfj/vad/resolve/main/silero_vad.onnx',
        },
        expectedSha256: 'a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28',
        maxBytes: 16 * 1024 * 1024,
      },
    ],
  },
  {
    id: 'paraformer-zh-streaming',
    role: 'streaming_draft',
    label: 'Paraformer-zh-streaming (int8)',
    sizeMb: 227,
    required: true,
    files: [
      {
        relativePath: 'encoder.int8.onnx',
        urls: {
          modelscope:
            'https://hf-mirror.com/csukuangfj/sherpa-onnx-streaming-paraformer-bilingual-zh-en/resolve/main/encoder.int8.onnx',
          huggingface:
            'https://huggingface.co/csukuangfj/sherpa-onnx-streaming-paraformer-bilingual-zh-en/resolve/main/encoder.int8.onnx',
        },
        expectedSha256: '81a70226a8934e6ed92aa1d4fc486b428b5398e2f2619ed4897b7294cab90e9a',
      },
      {
        relativePath: 'decoder.int8.onnx',
        urls: {
          modelscope:
            'https://hf-mirror.com/csukuangfj/sherpa-onnx-streaming-paraformer-bilingual-zh-en/resolve/main/decoder.int8.onnx',
          huggingface:
            'https://huggingface.co/csukuangfj/sherpa-onnx-streaming-paraformer-bilingual-zh-en/resolve/main/decoder.int8.onnx',
        },
        expectedSha256: 'f3cca9f77bb9d93c8fcbfb63ae617b6b1ee96818df3aa3b151c40658fe38594f',
      },
      {
        relativePath: 'tokens.txt',
        urls: {
          modelscope:
            'https://hf-mirror.com/csukuangfj/sherpa-onnx-streaming-paraformer-bilingual-zh-en/resolve/main/tokens.txt',
          huggingface:
            'https://huggingface.co/csukuangfj/sherpa-onnx-streaming-paraformer-bilingual-zh-en/resolve/main/tokens.txt',
        },
        expectedSha256: '59aba8873a2ed1e122c25fee421e25f283b63290efbde85c1f01a853d83cb6e6',
        maxBytes: 4 * 1024 * 1024,
      },
    ],
  },
  {
    id: 'sensevoice-small',
    role: 'final_asr',
    label: 'SenseVoiceSmall (int8)',
    sizeMb: 230,
    required: true,
    files: [
      {
        relativePath: 'model.int8.onnx',
        urls: {
          modelscope:
            'https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/model.int8.onnx',
          huggingface:
            'https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/model.int8.onnx',
        },
        expectedSha256: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51',
      },
      {
        relativePath: 'tokens.txt',
        urls: {
          modelscope:
            'https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/tokens.txt',
          huggingface:
            'https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/tokens.txt',
        },
        expectedSha256: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc',
        maxBytes: 4 * 1024 * 1024,
      },
    ],
  },
];

interface InstalledBundleManifestEntry {
  readonly id: VoiceModelBundleId;
  readonly sha256: string;
  readonly installed_at: string;
  readonly mirror: VoiceMirrorSource;
  readonly files: Readonly<Record<string, { readonly sha256: string; readonly bytes: number }>>;
}

interface InstalledManifest {
  readonly version: 1;
  readonly bundles: Readonly<Partial<Record<VoiceModelBundleId, InstalledBundleManifestEntry>>>;
}

export interface VoiceModelManagerOptions {
  readonly modelsDir: string;
  readonly bundles?: readonly VoiceModelBundleSpec[] | undefined;
  readonly allowPrivateHosts?: readonly string[] | undefined;
  readonly dnsLookup?: DnsLookupFn | undefined;
  readonly transportFetch?: TransportFetchFn | undefined;
  readonly onProgress?: ((progress: VoiceDownloadProgress) => void) | undefined;
}

function assertSafeChildPath(rootDir: string, relativePath: string): string {
  if (!relativePath || relativePath.includes('\0') || relativePath.startsWith('/')) {
    throw new AiloraError('ERR_VALIDATION', `Invalid model relative path "${relativePath}"`);
  }
  const normalizedRoot = resolve(rootDir);
  const resolvedTarget = resolve(normalizedRoot, relativePath);
  if (resolvedTarget !== normalizedRoot && !resolvedTarget.startsWith(normalizedRoot + sep)) {
    throw new AiloraError('ERR_VALIDATION', `Model path escapes models directory: ${relativePath}`);
  }
  return resolvedTarget;
}

function idleProgress(error: string | null = null): VoiceDownloadProgress {
  return {
    active: false,
    bundle_id: null,
    mirror: null,
    percent: 0,
    bytes_downloaded: 0,
    bytes_total: null,
    error,
  };
}

/**
 * Manages on-demand local ONNX model bundles under `<dataDir>/voice/models/` (ADR-0095).
 * Streams downloads with HTTPS+SSRF guard, incremental SHA-256 verification, atomic rename,
 * and clean cancellation. Never bundles model weights inside the repository.
 */
export class VoiceModelManager {
  readonly modelsDir: string;
  private readonly bundles: readonly VoiceModelBundleSpec[];
  private activeAbort: AbortController | null = null;
  private activePromise: Promise<void> | null = null;
  private progress: VoiceDownloadProgress = idleProgress();

  constructor(private readonly options: VoiceModelManagerOptions) {
    this.modelsDir = resolve(options.modelsDir);
    this.bundles = options.bundles ?? DEFAULT_VOICE_MODEL_BUNDLES;
  }

  getProgress(): VoiceDownloadProgress {
    return { ...this.progress };
  }

  isDownloading(): boolean {
    return this.activePromise !== null || this.activeAbort !== null;
  }

  private readManifest(): InstalledManifest {
    const filePath = join(this.modelsDir, MANIFEST_FILENAME);
    if (!existsSync(filePath)) return { version: 1, bundles: {} };
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<InstalledManifest>;
      if (parsed && parsed.version === 1 && parsed.bundles && typeof parsed.bundles === 'object') {
        return { version: 1, bundles: parsed.bundles };
      }
    } catch {
      // Corrupt manifest degrades cleanly to re-checking files / re-downloading
    }
    return { version: 1, bundles: {} };
  }

  private writeManifest(manifest: InstalledManifest): void {
    mkdirSync(this.modelsDir, { recursive: true });
    const target = join(this.modelsDir, MANIFEST_FILENAME);
    const tmp = `${target}.tmp`;
    writeFileSync(tmp, JSON.stringify(manifest, null, 2), 'utf8');
    renameSync(tmp, target);
  }

  listBundleStatuses(): readonly VoiceModelBundleStatus[] {
    const manifest = this.readManifest();
    return this.bundles.map((bundle) => {
      const bundleDir = join(this.modelsDir, bundle.id);
      const entry = manifest.bundles[bundle.id];
      const allFilesPresent = bundle.files.every((fileSpec) => {
        const dest = assertSafeChildPath(bundleDir, fileSpec.relativePath);
        if (!existsSync(dest)) return false;
        const st = statSync(dest);
        if (!st.isFile() || st.size <= 0) return false;
        const recorded = entry?.files?.[fileSpec.relativePath];
        if (recorded && recorded.bytes !== st.size) return false;
        return true;
      });
      return {
        id: bundle.id,
        role: bundle.role,
        label: bundle.label,
        size_mb: bundle.sizeMb,
        required: bundle.required,
        installed: allFilesPresent,
        installed_sha256: allFilesPresent ? (entry?.sha256 ?? null) : null,
        installed_at: allFilesPresent ? (entry?.installed_at ?? null) : null,
      };
    });
  }

  areRequiredModelsInstalled(): boolean {
    return this.listBundleStatuses()
      .filter((b) => b.required)
      .every((b) => b.installed);
  }

  private setProgress(next: VoiceDownloadProgress): void {
    this.progress = next;
    this.options.onProgress?.(next);
  }

  cancelDownload(): boolean {
    if (!this.activeAbort) return false;
    this.activeAbort.abort(new Error('Voice model download cancelled by user'));
    this.setProgress(idleProgress(null));
    return true;
  }

  /**
   * Starts downloading missing (or explicitly requested) model bundles asynchronously.
   * Returns `started: false` when everything requested is already installed.
   */
  startDownload(input: {
    readonly mirror: VoiceMirrorSource;
    readonly bundleIds?: readonly VoiceModelBundleId[] | undefined;
    readonly beforeWrite?: (() => Promise<void>) | undefined;
  }): { readonly started: boolean; readonly alreadyRunning: boolean } {
    if (this.activePromise) {
      return { started: false, alreadyRunning: true };
    }
    const statusById = new Map(this.listBundleStatuses().map((s) => [s.id, s]));
    const targetSpecs = this.bundles.filter((spec) => {
      if (input.bundleIds && input.bundleIds.length > 0) {
        return input.bundleIds.includes(spec.id);
      }
      return !statusById.get(spec.id)?.installed;
    });
    if (targetSpecs.length === 0) {
      this.setProgress(idleProgress(null));
      return { started: false, alreadyRunning: false };
    }

    const controller = new AbortController();
    this.activeAbort = controller;
    this.setProgress({
      active: true,
      bundle_id: targetSpecs[0]!.id,
      mirror: input.mirror,
      percent: 0,
      bytes_downloaded: 0,
      bytes_total: null,
      error: null,
    });

    const run = (async () => {
      if (input.beforeWrite) {
        await input.beforeWrite();
      }
      await this.downloadBundles(targetSpecs, input.mirror, controller.signal);
    })()
      .then(() => {
        this.setProgress(idleProgress(null));
      })
      .catch((err) => {
        const message = controller.signal.aborted
          ? null
          : err instanceof Error
            ? err.message
            : 'Voice model download failed';
        this.setProgress(idleProgress(message));
      })
      .finally(() => {
        if (this.activeAbort === controller) {
          this.activeAbort = null;
          this.activePromise = null;
        }
      });

    this.activePromise = run;
    return { started: true, alreadyRunning: false };
  }

  /** Awaits any in-flight download (primarily for deterministic tests & graceful shutdown). */
  async waitForDownload(): Promise<void> {
    if (this.activePromise) {
      await this.activePromise;
    }
  }

  private async downloadBundles(
    specs: readonly VoiceModelBundleSpec[],
    mirror: VoiceMirrorSource,
    signal: AbortSignal,
  ): Promise<void> {
    mkdirSync(this.modelsDir, { recursive: true });
    const tmpRoot = join(this.modelsDir, '.tmp');
    mkdirSync(tmpRoot, { recursive: true });
    // Sweep stale orphaned `.part` files left behind by prior interrupted downloads (ADR-0111).
    try {
      for (const entry of readdirSync(tmpRoot)) {
        if (entry.endsWith('.part')) {
          rmSync(join(tmpRoot, entry), { force: true });
        }
      }
    } catch {
      // Best-effort cleanup only.
    }

    const totalFiles = specs.reduce((acc, s) => acc + s.files.length, 0);
    let completedFiles = 0;

    for (const bundle of specs) {
      if (signal.aborted) throw new Error('cancelled');
      const bundleDir = join(this.modelsDir, bundle.id);
      mkdirSync(bundleDir, { recursive: true });

      const bundleHashes: Record<string, { sha256: string; bytes: number }> = {};
      for (const fileSpec of bundle.files) {
        if (signal.aborted) throw new Error('cancelled');
        const url = fileSpec.urls[mirror];
        const destPath = assertSafeChildPath(bundleDir, fileSpec.relativePath);
        mkdirSync(dirname(destPath), { recursive: true });
        const partPath = join(
          tmpRoot,
          `${bundle.id}-${fileSpec.relativePath.replace(/[^a-zA-Z0-9._-]/g, '_')}-${Date.now()}.part`,
        );

        const result = await this.downloadSingleFile({
          url,
          partPath,
          destPath,
          expectedSha256: fileSpec.expectedSha256,
          maxBytes: Math.min(fileSpec.maxBytes ?? MAX_VOICE_FILE_BYTES, MAX_VOICE_FILE_BYTES),
          signal,
          onChunk: (downloaded, total) => {
            if (signal.aborted) return;
            const fileFrac = total && total > 0 ? Math.min(1, downloaded / total) : 0;
            const pct = Math.min(
              99,
              Math.round(((completedFiles + fileFrac) / Math.max(1, totalFiles)) * 100),
            );
            this.setProgress({
              active: true,
              bundle_id: bundle.id,
              mirror,
              percent: pct,
              bytes_downloaded: downloaded,
              bytes_total: total,
              error: null,
            });
          },
        });

        bundleHashes[fileSpec.relativePath] = result;
        completedFiles += 1;
        if (!signal.aborted) {
          this.setProgress({
            active: true,
            bundle_id: bundle.id,
            mirror,
            percent: Math.min(99, Math.round((completedFiles / Math.max(1, totalFiles)) * 100)),
            bytes_downloaded: result.bytes,
            bytes_total: result.bytes,
            error: null,
          });
        }
      }

      // Compute deterministic aggregate bundle SHA-256 across sorted file digests.
      const combinedHash = createHash('sha256');
      for (const rel of Object.keys(bundleHashes).sort()) {
        combinedHash.update(`${rel}:${bundleHashes[rel]!.sha256}\n`, 'utf8');
      }
      const existing = this.readManifest();
      this.writeManifest({
        version: 1,
        bundles: {
          ...existing.bundles,
          [bundle.id]: {
            id: bundle.id,
            sha256: combinedHash.digest('hex'),
            installed_at: new Date().toISOString(),
            mirror,
            files: bundleHashes,
          },
        },
      });
    }
  }

  private async downloadSingleFile(input: {
    readonly url: string;
    readonly partPath: string;
    readonly destPath: string;
    readonly expectedSha256?: string | undefined;
    readonly maxBytes: number;
    readonly signal: AbortSignal;
    readonly onChunk: (downloaded: number, total: number | null) => void;
  }): Promise<{ readonly sha256: string; readonly bytes: number }> {
    let parsed: URL;
    try {
      parsed = new URL(input.url);
    } catch {
      throw new AiloraError('ERR_VALIDATION', `Invalid model download URL "${input.url}"`);
    }
    if (parsed.protocol !== 'https:') {
      throw new AiloraError('ERR_VALIDATION', 'Voice model downloads must use HTTPS');
    }
    if (parsed.username || parsed.password) {
      throw new AiloraError('ERR_VALIDATION', 'Voice model download URL credentials are forbidden');
    }

    const { response, finalTarget } = await fetchWithSsrfGuard(input.url, {
      allowPrivateHosts: this.options.allowPrivateHosts,
      dnsLookup: this.options.dnsLookup,
      transport: this.options.transportFetch,
      init: { method: 'GET', signal: input.signal },
      onRedirect: (nextTarget) => {
        if (nextTarget.url.protocol !== 'https:') {
          throw new AiloraError('ERR_SSRF_BLOCKED', 'Voice model redirect must remain HTTPS');
        }
      },
    });
    if (finalTarget.url.protocol !== 'https:') {
      await response.body?.cancel().catch(() => undefined);
      throw new AiloraError('ERR_SSRF_BLOCKED', 'Voice model redirect must remain HTTPS');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new AiloraError(
        'ERR_VALIDATION',
        `Voice model download failed with HTTP ${response.status}`,
      );
    }

    const headerLen = response.headers.get('content-length');
    const declaredTotal = headerLen ? Number.parseInt(headerLen, 10) : Number.NaN;
    const totalBytes = Number.isFinite(declaredTotal) && declaredTotal > 0 ? declaredTotal : null;
    if (totalBytes !== null && totalBytes > input.maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new AiloraError('ERR_VALIDATION', 'Voice model file exceeds safety size limit');
    }

    const hash = createHash('sha256');
    const ws = createWriteStream(input.partPath, { flags: 'w' });
    let streamError: Error | null = null;
    ws.on('error', (err) => {
      streamError = err;
    });
    let bytes = 0;

    const cleanupPart = async () => {
      try {
        if (!ws.closed) {
          await new Promise<void>((res) => {
            const timer = setTimeout(res, 500);
            timer.unref?.();
            ws.once('close', () => {
              clearTimeout(timer);
              res();
            });
            if (!ws.destroyed) {
              ws.destroy();
            }
          });
        }
      } catch {
        // ignore close errors
      }
      try {
        rmSync(input.partPath, { force: true });
      } catch {
        // ignore Windows EBUSY cleanup race
      }
    };

    try {
      if (!response.body) {
        const buf = Buffer.from(await response.arrayBuffer());
        if (buf.length > input.maxBytes) {
          throw new AiloraError('ERR_VALIDATION', 'Voice model file exceeds safety size limit');
        }
        hash.update(buf);
        bytes = buf.length;
        if (streamError) throw streamError;
        await new Promise<void>((res, rej) => ws.write(buf, (err) => (err ? rej(err) : res())));
        input.onChunk(bytes, totalBytes ?? bytes);
      } else {
        const reader = response.body.getReader();
        try {
          while (true) {
            if (input.signal.aborted) throw new Error('cancelled');
            if (streamError) throw streamError;
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            bytes += value.byteLength;
            if (bytes > input.maxBytes) {
              throw new AiloraError('ERR_VALIDATION', 'Voice model file exceeds safety size limit');
            }
            const chunkBuf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
            hash.update(chunkBuf);
            await new Promise<void>((res, rej) =>
              ws.write(chunkBuf, (err) => (err ? rej(err) : res())),
            );
            input.onChunk(bytes, totalBytes);
          }
        } finally {
          await reader.cancel().catch(() => undefined);
        }
      }
      if (streamError) throw streamError;
      await new Promise<void>((res, rej) => {
        ws.once('error', rej);
        ws.end(() => res());
      });
      await new Promise<void>((res) => {
        if (ws.closed) res();
        else ws.once('close', () => res());
      });

      if (bytes <= 0) {
        throw new AiloraError('ERR_VALIDATION', 'Downloaded voice model file is empty');
      }
      const actualSha = hash.digest('hex');
      if (input.expectedSha256 && actualSha !== input.expectedSha256.toLowerCase()) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Voice model SHA-256 mismatch (expected ${input.expectedSha256}, got ${actualSha})`,
        );
      }
      renameSync(input.partPath, input.destPath);
      return { sha256: actualSha, bytes };
    } catch (err) {
      await cleanupPart();
      throw err;
    }
  }
}
