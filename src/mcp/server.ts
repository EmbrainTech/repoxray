import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  RepoXrayConfigError,
  analyzeRepository,
  computeBlastRadius,
  parseRepoXrayConfigStrict,
} from '../core/index.js';
import type {
  BlastRadiusReport,
  CycleGroup,
  FileInput,
  RepoXrayConfig,
  RepoXrayReport,
  RuleViolation,
} from '../core/types.js';
import {
  DEFAULT_MAX_COMMITS,
  DEFAULT_MAX_FILES,
  RestrictedPathError,
  checkClaudePath,
  checkRedzonePath,
  detectRepoName,
  isResolvableRef,
  isSymbolicLinkOrJunction,
  readGitHistory,
  readRepoFilesAtRef,
  toPosixRelative,
  walkRepoFiles,
} from '../node/index.js';

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = [
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const;

export type McpProtocolVersion = (typeof SUPPORTED_MCP_PROTOCOL_VERSIONS)[number];
export type McpFrameMode = 'content-length' | 'ndjson';

export const DEFAULT_MAX_FRAME_BYTES = 4 * 1024 * 1024; // 4 MiB
export const MAX_HEADER_BYTES = 16 * 1024; // 16 KiB

export const JSONRPC_PARSE_ERROR = -32700;
export const JSONRPC_INVALID_REQUEST = -32600;
export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INVALID_PARAMS = -32602;
export const JSONRPC_INTERNAL_ERROR = -32603;

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

export interface McpToolCallResult {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError: boolean;
}

export interface McpServerOptions {
  cwd?: string;
  serverVersion?: string;
  maxFrameBytes?: number;
}

export interface StdioMcpOptions extends McpServerOptions {
  input?: Readable;
  output?: Writable;
  stderr?: Writable;
}

export class McpRpcError extends Error {
  public readonly code: number;
  public readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'McpRpcError';
    this.code = code;
    this.data = data;
  }
}

class ToolExecutionError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ToolExecutionError';
    this.code = code;
  }
}

export function readMcpPackageVersion(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(here, '..', '..', 'package.json');
    const raw = fs.readFileSync(pkgPath, 'utf8');
    const parsed = JSON.parse(raw) as { version?: string };
    return parsed.version ?? '1.1.0';
  } catch {
    return '1.1.0';
  }
}

export function encodeMcpFrame(payload: unknown, mode: McpFrameMode): Buffer {
  const json = JSON.stringify(payload);
  if (mode === 'content-length') {
    const body = Buffer.from(json, 'utf8');
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii');
    return Buffer.concat([header, body]);
  }
  return Buffer.from(`${json}\n`, 'utf8');
}

export interface DecodedFrameEvent {
  kind: 'message' | 'error';
  mode: McpFrameMode;
  rawText?: string;
  errorCode?: number;
  errorMessage?: string;
}

/**
 * Dual-mode streaming stdio frame decoder supporting both LSP-style `Content-Length`
 * headers (`\r\n\r\n` or `\n\n`) and NDJSON lines, with O(1)-memory oversized frame protection.
 */
export class McpFrameDecoder {
  private readonly maxFrameBytes: number;
  private buffer: Buffer = Buffer.alloc(0);
  private remainingDiscardBytes = 0;
  private discardUntilNewline = false;

  constructor(maxFrameBytes = DEFAULT_MAX_FRAME_BYTES) {
    if (!Number.isInteger(maxFrameBytes) || maxFrameBytes < 64) {
      throw new RangeError(`maxFrameBytes must be an integer >= 64, got ${maxFrameBytes}`);
    }
    this.maxFrameBytes = maxFrameBytes;
  }

  public push(chunk: Buffer): DecodedFrameEvent[] {
    const events: DecodedFrameEvent[] = [];
    if (chunk.length === 0) return events;

    let incoming = chunk;

    if (this.remainingDiscardBytes > 0) {
      if (incoming.length <= this.remainingDiscardBytes) {
        this.remainingDiscardBytes -= incoming.length;
        return events;
      }
      incoming = incoming.subarray(this.remainingDiscardBytes);
      this.remainingDiscardBytes = 0;
    }

    if (this.discardUntilNewline) {
      const nlIdx = incoming.indexOf(0x0a);
      if (nlIdx < 0) {
        return events;
      }
      incoming = incoming.subarray(nlIdx + 1);
      this.discardUntilNewline = false;
    }

    if (incoming.length > 0) {
      this.buffer = this.buffer.length === 0 ? Buffer.from(incoming) : Buffer.concat([this.buffer, incoming]);
    }

    this.drain(events, false);
    return events;
  }

  public flush(): DecodedFrameEvent[] {
    const events: DecodedFrameEvent[] = [];
    this.drain(events, true);
    return events;
  }

  private drain(events: DecodedFrameEvent[], isEof: boolean): void {
    while (this.buffer.length > 0) {
      // Skip leading blank lines (\r, \n) between frames
      let lead = 0;
      while (lead < this.buffer.length && (this.buffer[lead] === 0x0d || this.buffer[lead] === 0x0a)) {
        lead++;
      }
      if (lead > 0) {
        this.buffer = this.buffer.subarray(lead);
        if (this.buffer.length === 0) break;
      }

      if (this.looksLikeHeaderFrame(this.buffer)) {
        const headerEnd = this.findHeaderDelimiter(this.buffer);
        if (!headerEnd) {
          if (this.buffer.length > MAX_HEADER_BYTES) {
            events.push({
              kind: 'error',
              mode: 'content-length',
              errorCode: JSONRPC_INVALID_REQUEST,
              errorMessage: `MCP header section exceeds maximum allowed size (${MAX_HEADER_BYTES} bytes)`,
            });
            this.buffer = Buffer.alloc(0);
            this.discardUntilNewline = true;
            break;
          }
          if (isEof) {
            events.push({
              kind: 'error',
              mode: 'content-length',
              errorCode: JSONRPC_PARSE_ERROR,
              errorMessage: 'Incomplete Content-Length header block at EOF',
            });
            this.buffer = Buffer.alloc(0);
          }
          break;
        }

        const headerText = this.buffer.subarray(0, headerEnd.index).toString('ascii');
        const bodyStart = headerEnd.index + headerEnd.delimiterLength;
        const parsedLength = this.parseContentLengthHeader(headerText);

        if (parsedLength === null) {
          events.push({
            kind: 'error',
            mode: 'content-length',
            errorCode: JSONRPC_PARSE_ERROR,
            errorMessage: 'Invalid or missing Content-Length header value',
          });
          this.buffer = this.buffer.subarray(bodyStart);
          continue;
        }

        if (parsedLength > this.maxFrameBytes) {
          events.push({
            kind: 'error',
            mode: 'content-length',
            errorCode: JSONRPC_INVALID_REQUEST,
            errorMessage: `Frame size ${parsedLength} bytes exceeds maximum allowed ${this.maxFrameBytes} bytes`,
          });
          const afterHeader = this.buffer.subarray(bodyStart);
          if (afterHeader.length >= parsedLength) {
            this.buffer = afterHeader.subarray(parsedLength);
            continue;
          }
          this.remainingDiscardBytes = parsedLength - afterHeader.length;
          this.buffer = Buffer.alloc(0);
          break;
        }

        const totalFrameBytes = bodyStart + parsedLength;
        if (this.buffer.length < totalFrameBytes) {
          if (isEof) {
            events.push({
              kind: 'error',
              mode: 'content-length',
              errorCode: JSONRPC_PARSE_ERROR,
              errorMessage: `Incomplete Content-Length body at EOF (expected ${parsedLength} bytes, got ${this.buffer.length - bodyStart})`,
            });
            this.buffer = Buffer.alloc(0);
          }
          break;
        }

        const bodyBuf = this.buffer.subarray(bodyStart, totalFrameBytes);
        this.buffer = this.buffer.subarray(totalFrameBytes);
        events.push({
          kind: 'message',
          mode: 'content-length',
          rawText: bodyBuf.toString('utf8'),
        });
        continue;
      }

      // NDJSON framing path
      const nlIdx = this.buffer.indexOf(0x0a);
      if (nlIdx < 0) {
        if (this.buffer.length > this.maxFrameBytes) {
          events.push({
            kind: 'error',
            mode: 'ndjson',
            errorCode: JSONRPC_INVALID_REQUEST,
            errorMessage: `NDJSON frame exceeds maximum allowed ${this.maxFrameBytes} bytes`,
          });
          this.buffer = Buffer.alloc(0);
          this.discardUntilNewline = true;
          break;
        }
        if (isEof) {
          const lineBuf = this.stripTrailingCr(this.buffer);
          this.buffer = Buffer.alloc(0);
          if (lineBuf.length > 0) {
            events.push({
              kind: 'message',
              mode: 'ndjson',
              rawText: lineBuf.toString('utf8'),
            });
          }
        }
        break;
      }

      const rawLineBuf = this.stripTrailingCr(this.buffer.subarray(0, nlIdx));
      this.buffer = this.buffer.subarray(nlIdx + 1);

      if (rawLineBuf.length === 0) {
        continue;
      }
      if (rawLineBuf.length > this.maxFrameBytes) {
        events.push({
          kind: 'error',
          mode: 'ndjson',
          errorCode: JSONRPC_INVALID_REQUEST,
          errorMessage: `NDJSON frame size ${rawLineBuf.length} bytes exceeds maximum allowed ${this.maxFrameBytes} bytes`,
        });
        continue;
      }
      events.push({
        kind: 'message',
        mode: 'ndjson',
        rawText: rawLineBuf.toString('utf8'),
      });
    }
  }

  private stripTrailingCr(buf: Buffer): Buffer {
    if (buf.length > 0 && buf[buf.length - 1] === 0x0d) {
      return buf.subarray(0, buf.length - 1);
    }
    return buf;
  }

  private looksLikeHeaderFrame(buf: Buffer): boolean {
    const first = buf[0];
    // Fast path: JSON objects/arrays start with `{` or `[` (optionally preceded by space/tab)
    if (first === 0x7b || first === 0x5b) return false;
    const prefix = buf.subarray(0, Math.min(buf.length, 64)).toString('ascii');
    if (/^(?:content-length|content-type)\s*:/i.test(prefix)) {
      return true;
    }
    // Partial prefix while first bytes of `Content-Length:` or `Content-Type:` are still streaming in
    const lower = prefix.toLowerCase();
    if (
      prefix.length < 15 &&
      !prefix.includes('\n') &&
      ('content-length:'.startsWith(lower) || 'content-type:'.startsWith(lower))
    ) {
      return true;
    }
    return false;
  }

  private findHeaderDelimiter(buf: Buffer): { index: number; delimiterLength: number } | null {
    const crlf = buf.indexOf('\r\n\r\n');
    const lf = buf.indexOf('\n\n');
    if (crlf >= 0 && (lf < 0 || crlf < lf)) {
      return { index: crlf, delimiterLength: 4 };
    }
    if (lf >= 0) {
      return { index: lf, delimiterLength: 2 };
    }
    return null;
  }

  private parseContentLengthHeader(headerText: string): number | null {
    const lines = headerText.split(/\r?\n/);
    let lengthValue: number | null = null;
    for (const line of lines) {
      const colonIdx = line.indexOf(':');
      if (colonIdx <= 0) continue;
      const key = line.slice(0, colonIdx).trim().toLowerCase();
      if (key === 'content-length') {
        const raw = line.slice(colonIdx + 1).trim();
        if (!/^\d+$/.test(raw)) return null;
        const parsed = Number.parseInt(raw, 10);
        if (!Number.isSafeInteger(parsed) || parsed < 0) return null;
        if (lengthValue !== null && lengthValue !== parsed) return null;
        lengthValue = parsed;
      }
    }
    return lengthValue;
  }
}

export const MCP_TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  {
    name: 'repoxray_scan',
    description:
      'Deterministically scan a local repository (TS/JS/Python/Rust/Go) and return Architecture Health Grade/score, file & edge metrics, language breakdown, top Git hotspots, co-changes, bus-factor risks, and core module/directory structure summary.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: {
          type: 'string',
          minLength: 1,
          description: 'Local repository root directory path to analyze.',
        },
        includeTests: {
          type: 'boolean',
          description: 'Whether to include test files in the dependency graph (defaults to .repoxray.json or true).',
        },
        includeTypeCycles: {
          type: 'boolean',
          description: 'Whether to include type-only imports in primary cycle metrics (default: false).',
        },
        exclude: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description: 'POSIX glob patterns to exclude from analysis.',
        },
        extraIgnore: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description: 'Extra directory or glob patterns to ignore during filesystem traversal.',
        },
        configPath: {
          type: 'string',
          minLength: 1,
          description: 'Optional explicit path to a .repoxray.json configuration file.',
        },
        maxFiles: {
          type: 'integer',
          minimum: 1,
          maximum: 100000,
          description: `Maximum number of source files to scan (default: ${DEFAULT_MAX_FILES}).`,
        },
        maxCommits: {
          type: 'integer',
          minimum: 0,
          maximum: 10000,
          description: `Maximum number of git commits to mine for hotspots (default: ${DEFAULT_MAX_COMMITS}).`,
        },
        topN: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: 'Maximum items returned in topHotspots, topCoChanges, hubModules, and smells (default: 10).',
        },
      },
    },
    annotations: {
      title: 'RepoXray Architecture Scan',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'repoxray_blast_radius',
    description:
      'Compute deterministic reverse-dependency blast radius before editing one or more files. Returns direct & transitive dependents, impacted module list, risk score (0-100), risk tier (LOW/MEDIUM/HIGH/CRITICAL), touched hotspots, bus-factor alerts, and optional git cycle delta.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path', 'targets'],
      properties: {
        path: {
          type: 'string',
          minLength: 1,
          description: 'Local repository root directory path.',
        },
        targets: {
          description: 'Single target file path or non-empty array of target file paths (repo-relative POSIX paths or paths within the repository).',
          oneOf: [
            { type: 'string', minLength: 1 },
            {
              type: 'array',
              minItems: 1,
              items: { type: 'string', minLength: 1 },
            },
          ],
        },
        baseRef: {
          type: 'string',
          minLength: 1,
          description: 'Optional base git ref (e.g. main, HEAD~1) to compute cycle delta and trace deleted modules.',
        },
        includeTests: {
          type: 'boolean',
          description: 'Whether to include test files in the dependency graph.',
        },
        exclude: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description: 'POSIX glob patterns to exclude from analysis.',
        },
        extraIgnore: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description: 'Extra directory or glob patterns to ignore during traversal.',
        },
        maxFiles: {
          type: 'integer',
          minimum: 1,
          maximum: 100000,
          description: `Maximum source files to scan (default: ${DEFAULT_MAX_FILES}).`,
        },
        maxCommits: {
          type: 'integer',
          minimum: 0,
          maximum: 10000,
          description: `Maximum git commits to inspect for hotspot & bus-factor alerts (default: ${DEFAULT_MAX_COMMITS}).`,
        },
      },
    },
    annotations: {
      title: 'RepoXray Blast Radius',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'repoxray_cycles',
    description:
      'Accurately separate runtime dependency cycles from type-only dependency cycles (TS import type / inline type braces / Python TYPE_CHECKING) using iterative Tarjan SCCs and Go inter-package cycle detection, eliminating false positives.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: {
          type: 'string',
          minLength: 1,
          description: 'Local repository root directory path.',
        },
        includeTests: {
          type: 'boolean',
          description: 'Whether to include test files when detecting cycles.',
        },
        exclude: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description: 'POSIX glob patterns to exclude from analysis.',
        },
        extraIgnore: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description: 'Extra directory or glob patterns to ignore during traversal.',
        },
        maxFiles: {
          type: 'integer',
          minimum: 1,
          maximum: 100000,
          description: `Maximum source files to scan (default: ${DEFAULT_MAX_FILES}).`,
        },
      },
    },
    annotations: {
      title: 'RepoXray Cycle Detector',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'repoxray_check_rules',
    description:
      'Validate .repoxray.json architectural boundary rules (forbid / allowOnly), runtime cycle caps (maxCycles), and file complexity gates (maxFileComplexity), returning structured violations and a deterministic PASS/FAIL verdict.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: {
          type: 'string',
          minLength: 1,
          description: 'Local repository root directory path.',
        },
        configPath: {
          type: 'string',
          minLength: 1,
          description: 'Optional explicit path to a .repoxray.json rules file.',
        },
        includeTests: {
          type: 'boolean',
          description: 'Whether to include test files when evaluating rules.',
        },
        includeTypeCycles: {
          type: 'boolean',
          description: 'Whether to count type-only cycles toward maxCycles.',
        },
        exclude: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description: 'POSIX glob patterns to exclude from analysis.',
        },
        extraIgnore: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description: 'Extra directory or glob patterns to ignore during traversal.',
        },
        maxCycles: {
          type: 'integer',
          minimum: 0,
          description: 'Optional override for maximum permitted runtime cycles.',
        },
        maxFileComplexity: {
          type: 'integer',
          minimum: 1,
          description: 'Optional override for maximum permitted per-file cyclomatic complexity.',
        },
        failOnWarnings: {
          type: 'boolean',
          description: 'Whether warning-level violations (such as maxFileComplexity) cause FAIL (default: true).',
        },
        maxFiles: {
          type: 'integer',
          minimum: 1,
          maximum: 100000,
          description: `Maximum source files to scan (default: ${DEFAULT_MAX_FILES}).`,
        },
      },
    },
    annotations: {
      title: 'RepoXray Architecture Rules Gate',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: readonly string[], context: string): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new McpRpcError(JSONRPC_INVALID_PARAMS, `Unknown argument "${key}" for ${context}`);
    }
  }
}

function requireNonEmptyString(obj: Record<string, unknown>, key: string, context: string): string {
  const val = obj[key];
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw new McpRpcError(JSONRPC_INVALID_PARAMS, `Argument "${key}" for ${context} must be a non-empty string`);
  }
  return val.trim();
}

function optionalNonEmptyString(obj: Record<string, unknown>, key: string, context: string): string | undefined {
  const val = obj[key];
  if (val === undefined) return undefined;
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw new McpRpcError(JSONRPC_INVALID_PARAMS, `Argument "${key}" for ${context} must be a non-empty string`);
  }
  return val.trim();
}

function optionalBoolean(obj: Record<string, unknown>, key: string, context: string): boolean | undefined {
  const val = obj[key];
  if (val === undefined) return undefined;
  if (typeof val !== 'boolean') {
    throw new McpRpcError(JSONRPC_INVALID_PARAMS, `Argument "${key}" for ${context} must be a boolean`);
  }
  return val;
}

function optionalInt(
  obj: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
  context: string,
): number | undefined {
  const val = obj[key];
  if (val === undefined) return undefined;
  if (typeof val !== 'number' || !Number.isInteger(val) || val < min || val > max) {
    throw new McpRpcError(
      JSONRPC_INVALID_PARAMS,
      `Argument "${key}" for ${context} must be an integer between ${min} and ${max}`,
    );
  }
  return val;
}

function optionalStringArray(obj: Record<string, unknown>, key: string, context: string): string[] | undefined {
  const val = obj[key];
  if (val === undefined) return undefined;
  if (!Array.isArray(val) || !val.every((item) => typeof item === 'string' && item.trim().length > 0)) {
    throw new McpRpcError(
      JSONRPC_INVALID_PARAMS,
      `Argument "${key}" for ${context} must be an array of non-empty strings`,
    );
  }
  return val.map((item) => item.trim());
}

function requireTargetsArray(obj: Record<string, unknown>, context: string): string[] {
  const raw = obj.targets;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new McpRpcError(JSONRPC_INVALID_PARAMS, `Argument "targets" for ${context} must be non-empty`);
    }
    return [trimmed];
  }
  if (Array.isArray(raw)) {
    if (raw.length === 0) {
      throw new McpRpcError(JSONRPC_INVALID_PARAMS, `Argument "targets" for ${context} must be a non-empty array`);
    }
    const out: string[] = [];
    for (let i = 0; i < raw.length; i++) {
      const item = raw[i];
      if (typeof item !== 'string' || item.trim().length === 0) {
        throw new McpRpcError(
          JSONRPC_INVALID_PARAMS,
          `Argument "targets[${i}]" for ${context} must be a non-empty string`,
        );
      }
      out.push(item.trim());
    }
    return out;
  }
  throw new McpRpcError(
    JSONRPC_INVALID_PARAMS,
    `Argument "targets" for ${context} must be a non-empty string or an array of non-empty strings`,
  );
}

interface LoadedRepoContext {
  targetDir: string;
  repoName: string;
  inputFiles: FileInput[];
  truncated: boolean;
  config: RepoXrayConfig | undefined;
  configSource: string | null;
}

function assertAllowedDirectory(rawPath: string, baseCwd: string): string {
  const targetDir = path.resolve(baseCwd, rawPath);
  const claude = checkClaudePath(targetDir);
  if (claude.blocked) {
    throw new ToolExecutionError(
      'RESTRICTED_PATH',
      `Refusing to scan restricted Claude path (${claude.reason}): ${rawPath}`,
    );
  }
  const redzone = checkRedzonePath(targetDir);
  if (redzone.blocked) {
    throw new ToolExecutionError(
      'RESTRICTED_PATH',
      `Refusing to scan restricted redzone path (${redzone.reason}): ${rawPath}`,
    );
  }
  if (!fs.existsSync(targetDir)) {
    throw new ToolExecutionError('PATH_NOT_FOUND', `Target repository path does not exist: ${rawPath}`);
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(targetDir);
  } catch (err) {
    throw new ToolExecutionError(
      'PATH_UNREADABLE',
      `Unable to stat target path ${rawPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!stat.isDirectory()) {
    throw new ToolExecutionError('NOT_A_DIRECTORY', `Target path is not a directory: ${rawPath}`);
  }
  let realTargetDir: string;
  try {
    realTargetDir = fs.realpathSync(targetDir);
  } catch (err) {
    throw new ToolExecutionError(
      'PATH_UNREADABLE',
      `Unable to resolve realpath for ${rawPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const realClaude = checkClaudePath(realTargetDir);
  if (realClaude.blocked) {
    throw new ToolExecutionError(
      'RESTRICTED_PATH',
      `Refusing to scan symlink/junction resolving to restricted Claude path (${realClaude.reason}): ${rawPath}`,
    );
  }
  const realRedzone = checkRedzonePath(realTargetDir);
  if (realRedzone.blocked) {
    throw new ToolExecutionError(
      'RESTRICTED_PATH',
      `Refusing to scan symlink/junction resolving to restricted redzone path (${realRedzone.reason}): ${rawPath}`,
    );
  }
  return realTargetDir;
}

function loadValidatedConfig(
  targetDir: string,
  baseCwd: string,
  inputFiles: FileInput[],
  explicitConfigPath?: string,
): { config: RepoXrayConfig | undefined; configSource: string | null } {
  if (explicitConfigPath) {
    const absCfg = path.isAbsolute(explicitConfigPath)
      ? path.resolve(explicitConfigPath)
      : fs.existsSync(path.resolve(targetDir, explicitConfigPath))
        ? path.resolve(targetDir, explicitConfigPath)
        : path.resolve(baseCwd, explicitConfigPath);

    const cfgClaude = checkClaudePath(absCfg);
    if (cfgClaude.blocked) {
      throw new ToolExecutionError(
        'RESTRICTED_PATH',
        `Refusing to read configPath from restricted Claude path (${cfgClaude.reason}): ${explicitConfigPath}`,
      );
    }
    const cfgRedzone = checkRedzonePath(absCfg);
    if (cfgRedzone.blocked) {
      throw new ToolExecutionError(
        'RESTRICTED_PATH',
        `Refusing to read configPath from restricted redzone path (${cfgRedzone.reason}): ${explicitConfigPath}`,
      );
    }
    if (isSymbolicLinkOrJunction(absCfg)) {
      throw new ToolExecutionError(
        'RESTRICTED_PATH',
        `Refusing to read configPath through symlink or junction: ${explicitConfigPath}`,
      );
    }
    if (!fs.existsSync(absCfg) || !fs.lstatSync(absCfg).isFile()) {
      throw new ToolExecutionError('CONFIG_NOT_FOUND', `Config file not found: ${explicitConfigPath}`);
    }
    let realCfg: string;
    try {
      realCfg = fs.realpathSync(absCfg);
    } catch (err) {
      throw new ToolExecutionError(
        'CONFIG_UNREADABLE',
        `Unable to resolve realpath for configPath ${explicitConfigPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const realCfgClaude = checkClaudePath(realCfg);
    if (realCfgClaude.blocked) {
      throw new ToolExecutionError(
        'RESTRICTED_PATH',
        `Refusing to read configPath resolving to restricted Claude path (${realCfgClaude.reason}): ${explicitConfigPath}`,
      );
    }
    const realCfgRedzone = checkRedzonePath(realCfg);
    if (realCfgRedzone.blocked) {
      throw new ToolExecutionError(
        'RESTRICTED_PATH',
        `Refusing to read configPath resolving to restricted redzone path (${realCfgRedzone.reason}): ${explicitConfigPath}`,
      );
    }
    try {
      const parsed = parseRepoXrayConfigStrict(fs.readFileSync(realCfg, 'utf8'), explicitConfigPath);
      return { config: parsed, configSource: explicitConfigPath };
    } catch (err) {
      throw new ToolExecutionError(
        'INVALID_CONFIG',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  const snapshotCfg = inputFiles.find((f) => f.path.toLowerCase() === '.repoxray.json');
  if (snapshotCfg) {
    try {
      return {
        config: parseRepoXrayConfigStrict(snapshotCfg.content, snapshotCfg.path),
        configSource: snapshotCfg.path,
      };
    } catch (err) {
      throw new ToolExecutionError(
        'INVALID_CONFIG',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  const diskCfg = path.join(targetDir, '.repoxray.json');
  let diskStat: fs.Stats | null = null;
  try {
    diskStat = fs.lstatSync(diskCfg);
  } catch {
    diskStat = null;
  }

  if (diskStat !== null) {
    const diskClaude = checkClaudePath(diskCfg);
    if (diskClaude.blocked) {
      throw new ToolExecutionError(
        'RESTRICTED_PATH',
        `Refusing to read .repoxray.json from restricted Claude path (${diskClaude.reason})`,
      );
    }
    const diskRedzone = checkRedzonePath(diskCfg);
    if (diskRedzone.blocked) {
      throw new ToolExecutionError(
        'RESTRICTED_PATH',
        `Refusing to read .repoxray.json from restricted redzone path (${diskRedzone.reason})`,
      );
    }
    if (!diskStat.isSymbolicLink() && !isSymbolicLinkOrJunction(diskCfg) && diskStat.isFile()) {
      try {
        return {
          config: parseRepoXrayConfigStrict(fs.readFileSync(diskCfg, 'utf8'), '.repoxray.json'),
          configSource: '.repoxray.json',
        };
      } catch (err) {
        throw new ToolExecutionError(
          'INVALID_CONFIG',
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }

  return { config: undefined, configSource: null };
}

function loadRepositoryContext(params: {
  rawPath: string;
  baseCwd: string;
  configPath?: string;
  extraIgnore?: string[];
  maxFiles?: number;
}): LoadedRepoContext {
  const targetDir = assertAllowedDirectory(params.rawPath, params.baseCwd);
  let walkRes: { files: FileInput[]; truncated: boolean };
  try {
    walkRes = walkRepoFiles(targetDir, {
      maxFiles: params.maxFiles ?? DEFAULT_MAX_FILES,
      extraIgnore: params.extraIgnore,
    });
  } catch (err) {
    if (err instanceof RestrictedPathError) {
      throw new ToolExecutionError('RESTRICTED_PATH', err.message);
    }
    throw new ToolExecutionError(
      'SCAN_ERROR',
      `Error scanning files: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const { config, configSource } = loadValidatedConfig(
    targetDir,
    params.baseCwd,
    walkRes.files,
    params.configPath,
  );
  const repoName = detectRepoName(targetDir);

  const inputFiles = params.configPath
    ? walkRes.files.filter((f) => f.path.toLowerCase() !== '.repoxray.json')
    : walkRes.files;

  return {
    targetDir,
    repoName,
    inputFiles,
    truncated: walkRes.truncated,
    config,
    configSource,
  };
}

function normalizeTargetFilePath(rawTarget: string, targetDir: string): string {
  const trimmed = rawTarget.trim();
  if (path.isAbsolute(trimmed)) {
    const rel = path.relative(targetDir, trimmed);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new McpRpcError(
        JSONRPC_INVALID_PARAMS,
        `Target file "${rawTarget}" is outside repository root "${targetDir}"`,
      );
    }
    return toPosixRelative(rel);
  }
  const normalized = toPosixRelative(trimmed);
  if (normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) {
    throw new McpRpcError(
      JSONRPC_INVALID_PARAMS,
      `Target file "${rawTarget}" must not traverse outside repository root`,
    );
  }
  return normalized;
}

function analyzeOrThrow(
  files: FileInput[],
  commits: ReturnType<typeof readGitHistory>['commits'],
  options: Parameters<typeof analyzeRepository>[2],
): RepoXrayReport {
  try {
    return analyzeRepository(files, commits, options);
  } catch (err) {
    if (err instanceof RepoXrayConfigError) {
      throw new ToolExecutionError('INVALID_CONFIG', err.message);
    }
    throw new ToolExecutionError(
      'ANALYSIS_ERROR',
      err instanceof Error ? err.message : String(err),
    );
  }
}

function summarizeDirectories(report: RepoXrayReport, topN: number): Array<{
  directory: string;
  fileCount: number;
  totalLoc: number;
  avgComplexity: number;
  inCycleFiles: number;
}> {
  const byDir = new Map<
    string,
    { fileCount: number; totalLoc: number; totalComplexity: number; inCycleFiles: number }
  >();
  for (const node of report.nodes) {
    const key = node.directory || '(root)';
    const cur = byDir.get(key) ?? {
      fileCount: 0,
      totalLoc: 0,
      totalComplexity: 0,
      inCycleFiles: 0,
    };
    cur.fileCount += 1;
    cur.totalLoc += node.loc;
    cur.totalComplexity += node.complexity;
    if (node.cycleId !== null) cur.inCycleFiles += 1;
    byDir.set(key, cur);
  }
  return Array.from(byDir.entries())
    .map(([directory, agg]) => ({
      directory,
      fileCount: agg.fileCount,
      totalLoc: agg.totalLoc,
      avgComplexity: Math.round((agg.totalComplexity / agg.fileCount) * 100) / 100,
      inCycleFiles: agg.inCycleFiles,
    }))
    .sort((a, b) => b.fileCount - a.fileCount || (a.directory < b.directory ? -1 : 1))
    .slice(0, topN);
}

function summarizeHubModules(report: RepoXrayReport, topN: number): Array<{
  path: string;
  language: string;
  inDegree: number;
  outDegree: number;
  totalDegree: number;
  complexity: number;
  cycleId: string | null;
}> {
  return [...report.nodes]
    .sort((a, b) => {
      if (b.inDegree !== a.inDegree) return b.inDegree - a.inDegree;
      const degDiff = b.inDegree + b.outDegree - (a.inDegree + a.outDegree);
      if (degDiff !== 0) return degDiff;
      return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    })
    .slice(0, topN)
    .map((n) => ({
      path: n.path,
      language: n.language,
      inDegree: n.inDegree,
      outDegree: n.outDegree,
      totalDegree: n.inDegree + n.outDegree,
      complexity: n.complexity,
      cycleId: n.cycleId,
    }));
}

export class RepoXrayMcpServer {
  private readonly cwd: string;
  private readonly serverVersion: string;
  private negotiatedProtocolVersion: McpProtocolVersion = SUPPORTED_MCP_PROTOCOL_VERSIONS[0];

  constructor(options: McpServerOptions = {}) {
    this.cwd = options.cwd ?? process.cwd();
    this.serverVersion = options.serverVersion ?? readMcpPackageVersion();
  }

  public getProtocolVersion(): McpProtocolVersion {
    return this.negotiatedProtocolVersion;
  }

  public handleRawJsonMessage(rawText: string): JsonRpcResponse | null {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      return this.makeErrorResponse(
        null,
        JSONRPC_PARSE_ERROR,
        `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return this.handleParsedMessage(parsed);
  }

  public handleParsedMessage(message: unknown): JsonRpcResponse | null {
    if (!isPlainObject(message)) {
      return this.makeErrorResponse(
        null,
        JSONRPC_INVALID_REQUEST,
        'JSON-RPC message must be a single JSON object',
      );
    }

    const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
    let id: JsonRpcId = null;
    if (hasId) {
      const rawId = message.id;
      if (
        rawId !== null &&
        typeof rawId !== 'string' &&
        (typeof rawId !== 'number' || !Number.isFinite(rawId))
      ) {
        return this.makeErrorResponse(
          null,
          JSONRPC_INVALID_REQUEST,
          'JSON-RPC "id" must be a string, finite number, or null',
        );
      }
      id = rawId;
    }

    if (message.jsonrpc !== '2.0') {
      return this.makeErrorResponse(
        hasId ? id : null,
        JSONRPC_INVALID_REQUEST,
        'Invalid JSON-RPC version: expected "2.0"',
      );
    }

    if (typeof message.method !== 'string' || message.method.trim().length === 0) {
      return this.makeErrorResponse(
        hasId ? id : null,
        JSONRPC_INVALID_REQUEST,
        'JSON-RPC "method" must be a non-empty string',
      );
    }

    const method = message.method;
    const params = message.params;

    // Notifications (no `id` field) must not produce a JSON-RPC response
    if (!hasId) {
      return null;
    }

    try {
      const result = this.dispatchMethod(method, params);
      return {
        jsonrpc: '2.0',
        id,
        result,
      };
    } catch (err) {
      if (err instanceof McpRpcError) {
        return this.makeErrorResponse(id, err.code, err.message, err.data);
      }
      return this.makeErrorResponse(
        id,
        JSONRPC_INTERNAL_ERROR,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  public makeErrorResponse(
    id: JsonRpcId,
    code: number,
    message: string,
    data?: unknown,
  ): JsonRpcResponse {
    return {
      jsonrpc: '2.0',
      id,
      error: data !== undefined ? { code, message, data } : { code, message },
    };
  }

  private dispatchMethod(method: string, params: unknown): unknown {
    switch (method) {
      case 'initialize':
        return this.handleInitialize(params);
      case 'ping':
        return {};
      case 'tools/list':
        if (params !== undefined && !isPlainObject(params)) {
          throw new McpRpcError(JSONRPC_INVALID_PARAMS, 'tools/list params must be an object');
        }
        return { tools: MCP_TOOL_DEFINITIONS };
      case 'tools/call':
        return this.handleToolsCall(params);
      default:
        throw new McpRpcError(JSONRPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }

  private handleInitialize(params: unknown): Record<string, unknown> {
    if (params !== undefined && !isPlainObject(params)) {
      throw new McpRpcError(JSONRPC_INVALID_PARAMS, 'initialize params must be an object');
    }

    let negotiated: McpProtocolVersion = SUPPORTED_MCP_PROTOCOL_VERSIONS[0];
    if (params && params.protocolVersion !== undefined) {
      if (typeof params.protocolVersion !== 'string' || params.protocolVersion.trim().length === 0) {
        throw new McpRpcError(
          JSONRPC_INVALID_PARAMS,
          'initialize params.protocolVersion must be a non-empty string',
        );
      }
      const requested = params.protocolVersion.trim();
      const matched = SUPPORTED_MCP_PROTOCOL_VERSIONS.find((v) => v === requested);
      if (matched) {
        negotiated = matched;
      }
    }

    this.negotiatedProtocolVersion = negotiated;
    return {
      protocolVersion: negotiated,
      capabilities: {
        tools: { listChanged: false },
      },
      serverInfo: {
        name: 'repoxray',
        version: this.serverVersion,
      },
    };
  }

  private handleToolsCall(params: unknown): McpToolCallResult {
    if (!isPlainObject(params)) {
      throw new McpRpcError(JSONRPC_INVALID_PARAMS, 'tools/call params must be an object');
    }
    const toolName = params.name;
    if (typeof toolName !== 'string' || toolName.trim().length === 0) {
      throw new McpRpcError(JSONRPC_INVALID_PARAMS, 'tools/call requires a non-empty string "name"');
    }

    const rawArgs = params.arguments === undefined ? {} : params.arguments;
    if (!isPlainObject(rawArgs)) {
      throw new McpRpcError(JSONRPC_INVALID_PARAMS, 'tools/call "arguments" must be a JSON object');
    }

    try {
      let payload: Record<string, unknown>;
      switch (toolName) {
        case 'repoxray_scan':
          payload = this.executeScan(rawArgs);
          break;
        case 'repoxray_blast_radius':
          payload = this.executeBlastRadius(rawArgs);
          break;
        case 'repoxray_cycles':
          payload = this.executeCycles(rawArgs);
          break;
        case 'repoxray_check_rules':
          payload = this.executeCheckRules(rawArgs);
          break;
        default:
          throw new McpRpcError(JSONRPC_INVALID_PARAMS, `Unknown tool: ${toolName}`);
      }

      const result: McpToolCallResult = {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        isError: false,
      };
      if (this.negotiatedProtocolVersion === '2025-06-18') {
        result.structuredContent = payload;
      }
      return result;
    } catch (err) {
      if (err instanceof McpRpcError) {
        throw err;
      }
      const code = err instanceof ToolExecutionError ? err.code : 'EXECUTION_ERROR';
      const message = err instanceof Error ? err.message : String(err);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ error: { code, message } }, null, 2),
          },
        ],
        isError: true,
      };
    }
  }

  private executeScan(args: Record<string, unknown>): Record<string, unknown> {
    assertAllowedKeys(
      args,
      [
        'path',
        'includeTests',
        'includeTypeCycles',
        'exclude',
        'extraIgnore',
        'configPath',
        'maxFiles',
        'maxCommits',
        'topN',
      ],
      'repoxray_scan',
    );

    const rawPath = requireNonEmptyString(args, 'path', 'repoxray_scan');
    const includeTests = optionalBoolean(args, 'includeTests', 'repoxray_scan');
    const includeTypeCycles = optionalBoolean(args, 'includeTypeCycles', 'repoxray_scan');
    const exclude = optionalStringArray(args, 'exclude', 'repoxray_scan');
    const extraIgnore = optionalStringArray(args, 'extraIgnore', 'repoxray_scan');
    const configPath = optionalNonEmptyString(args, 'configPath', 'repoxray_scan');
    const maxFiles = optionalInt(args, 'maxFiles', 1, 100000, 'repoxray_scan');
    const maxCommits = optionalInt(args, 'maxCommits', 0, 10000, 'repoxray_scan');
    const topN = optionalInt(args, 'topN', 1, 50, 'repoxray_scan') ?? 10;

    const ctx = loadRepositoryContext({
      rawPath,
      baseCwd: this.cwd,
      configPath,
      extraIgnore,
      maxFiles,
    });

    const gitRes =
      maxCommits === 0
        ? { commits: [], historyStatus: 'unavailable' as const }
        : readGitHistory(ctx.targetDir, maxCommits ?? DEFAULT_MAX_COMMITS, 'HEAD');

    const report = analyzeOrThrow(ctx.inputFiles, gitRes.commits, {
      repoName: ctx.repoName,
      truncated: ctx.truncated,
      ...(ctx.config ? { config: ctx.config } : {}),
      ...(includeTests !== undefined ? { includeTests } : {}),
      ...(includeTypeCycles !== undefined ? { includeTypeCycles } : {}),
      ...(exclude && exclude.length > 0 ? { exclude } : {}),
    });
    report.hotspots.historyStatus = gitRes.historyStatus;

    return {
      repoName: report.repoName,
      targetPath: ctx.targetDir,
      truncated: report.truncated,
      health: {
        grade: report.summary.healthGrade,
        score: report.summary.healthScore,
        orphanCount: report.health.orphanCount,
        orphanRatio: report.health.orphanRatio,
        maxFanIn: report.health.maxFanIn,
        maxFanOut: report.health.maxFanOut,
        hiddenCoChangeCount: report.health.hiddenCoChangeCount,
        breakdown: report.health.breakdown,
      },
      stats: {
        totalFiles: report.summary.totalFiles,
        totalLoc: report.summary.totalLoc,
        totalCodeLines: report.summary.totalCodeLines,
        totalInternalEdges: report.summary.totalInternalEdges,
        runtimeEdges: report.summary.runtimeEdges,
        typeOnlyEdges: report.summary.typeOnlyEdges,
        totalExternalPackages: report.summary.totalExternalPackages,
        cycleCount: report.summary.cycleCount,
        typeOnlyCycleCount: report.summary.typeOnlyCycleCount,
        filesInCycles: report.summary.filesInCycles,
        avgComplexity: report.summary.avgComplexity,
        ruleViolationCount: report.summary.ruleViolationCount,
      },
      languages: report.summary.languages,
      gitHistory: {
        status: report.hotspots.historyStatus,
        totalCommitsAnalyzed: report.hotspots.totalCommitsAnalyzed,
      },
      topHotspots: report.hotspots.hotspots.slice(0, topN),
      topCoChanges: report.hotspots.coChanges.slice(0, topN),
      busFactorWarnings: report.hotspots.busFactorWarnings.slice(0, topN),
      structureSummary: {
        directories: summarizeDirectories(report, topN),
        hubModules: summarizeHubModules(report, topN),
        smells: report.health.smells.slice(0, topN),
      },
    };
  }

  private executeBlastRadius(args: Record<string, unknown>): Record<string, unknown> {
    assertAllowedKeys(
      args,
      [
        'path',
        'targets',
        'baseRef',
        'includeTests',
        'exclude',
        'extraIgnore',
        'maxFiles',
        'maxCommits',
      ],
      'repoxray_blast_radius',
    );

    const rawPath = requireNonEmptyString(args, 'path', 'repoxray_blast_radius');
    const rawTargets = requireTargetsArray(args, 'repoxray_blast_radius');
    const baseRef = optionalNonEmptyString(args, 'baseRef', 'repoxray_blast_radius');
    const includeTests = optionalBoolean(args, 'includeTests', 'repoxray_blast_radius');
    const exclude = optionalStringArray(args, 'exclude', 'repoxray_blast_radius');
    const extraIgnore = optionalStringArray(args, 'extraIgnore', 'repoxray_blast_radius');
    const maxFiles = optionalInt(args, 'maxFiles', 1, 100000, 'repoxray_blast_radius');
    const maxCommits = optionalInt(args, 'maxCommits', 0, 10000, 'repoxray_blast_radius');

    const ctx = loadRepositoryContext({
      rawPath,
      baseCwd: this.cwd,
      extraIgnore,
      maxFiles,
    });

    const normalizedTargets = rawTargets.map((t) => normalizeTargetFilePath(t, ctx.targetDir));
    const gitRes =
      maxCommits === 0
        ? { commits: [], historyStatus: 'unavailable' as const }
        : readGitHistory(ctx.targetDir, maxCommits ?? DEFAULT_MAX_COMMITS, 'HEAD');

    const analysisOpts = {
      repoName: ctx.repoName,
      truncated: ctx.truncated,
      ...(ctx.config ? { config: ctx.config } : {}),
      ...(includeTests !== undefined ? { includeTests } : {}),
      ...(exclude && exclude.length > 0 ? { exclude } : {}),
    };

    const report = analyzeOrThrow(ctx.inputFiles, gitRes.commits, analysisOpts);
    report.hotspots.historyStatus = gitRes.historyStatus;

    let baseReport: RepoXrayReport | undefined;
    if (baseRef) {
      if (baseRef.startsWith('-') || /[\0\r\n]/.test(baseRef)) {
        throw new McpRpcError(
          JSONRPC_INVALID_PARAMS,
          `Argument "baseRef" for repoxray_blast_radius must be a valid git ref (cannot start with "-" or contain control characters)`,
        );
      }
      if (!isResolvableRef(ctx.targetDir, baseRef)) {
        throw new ToolExecutionError(
          'INVALID_GIT_REF',
          `Base git ref "${baseRef}" is not resolvable in ${rawPath}`,
        );
      }
      const snap = readRepoFilesAtRef(ctx.targetDir, baseRef, maxFiles ?? DEFAULT_MAX_FILES, {
        extraIgnore,
      });
      if (!snap.ok) {
        throw new ToolExecutionError(
          'GIT_SNAPSHOT_ERROR',
          snap.reason ?? `Unable to read repository snapshot at "${baseRef}"`,
        );
      }
      try {
        baseReport = analyzeRepository(snap.files, [], {
          ...analysisOpts,
          truncated: snap.truncated,
        });
      } catch {
        baseReport = analyzeRepository(
          snap.files.filter((f) => f.path.toLowerCase() !== '.repoxray.json'),
          [],
          { ...analysisOpts, config: undefined, truncated: snap.truncated },
        );
      }
    }

    const blast: BlastRadiusReport = computeBlastRadius(report, normalizedTargets, baseReport);

    const activeNodeSet = new Set(report.nodes.map((n) => n.path));
    const baseNodeSet = new Set((baseReport?.nodes ?? []).map((n) => n.path));
    const unresolvedTargets = blast.changedFiles.filter(
      (f) => !activeNodeSet.has(f) && !baseNodeSet.has(f),
    );
    const impactedModules = Array.from(
      new Set([
        ...blast.changedFiles.filter((f) => activeNodeSet.has(f) || baseNodeSet.has(f)),
        ...blast.transitiveDependents.map((n) => n.path),
      ]),
    ).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    return {
      repoName: report.repoName,
      targetPath: ctx.targetDir,
      targets: blast.changedFiles,
      unresolvedTargets,
      riskScore: blast.riskScore,
      riskTier: blast.riskTier,
      totalFiles: report.summary.totalFiles,
      totalImpactedCount: blast.totalImpactedCount,
      impactedRatioPercent: blast.impactedRatioPercent,
      directDependents: blast.directDependents,
      transitiveDependents: blast.transitiveDependents,
      impactedModules,
      touchedHotspots: blast.touchedHotspots,
      busFactorAlerts: blast.busFactorAlerts,
      cycleDelta: blast.cycleDelta,
      summaryLines: blast.summaryLines,
    };
  }

  private executeCycles(args: Record<string, unknown>): Record<string, unknown> {
    assertAllowedKeys(
      args,
      ['path', 'includeTests', 'exclude', 'extraIgnore', 'maxFiles'],
      'repoxray_cycles',
    );

    const rawPath = requireNonEmptyString(args, 'path', 'repoxray_cycles');
    const includeTests = optionalBoolean(args, 'includeTests', 'repoxray_cycles');
    const exclude = optionalStringArray(args, 'exclude', 'repoxray_cycles');
    const extraIgnore = optionalStringArray(args, 'extraIgnore', 'repoxray_cycles');
    const maxFiles = optionalInt(args, 'maxFiles', 1, 100000, 'repoxray_cycles');

    const ctx = loadRepositoryContext({
      rawPath,
      baseCwd: this.cwd,
      extraIgnore,
      maxFiles,
    });

    // Always force `includeTypeCycles: false` so runtimeCycles and typeOnlyCycles stay strictly separated
    const report = analyzeOrThrow(ctx.inputFiles, [], {
      repoName: ctx.repoName,
      truncated: ctx.truncated,
      ...(ctx.config ? { config: ctx.config } : {}),
      ...(includeTests !== undefined ? { includeTests } : {}),
      includeTypeCycles: false,
      ...(exclude && exclude.length > 0 ? { exclude } : {}),
    });

    const runtimeCycles: CycleGroup[] = report.cycles;
    const typeOnlyCycles: CycleGroup[] = report.typeOnlyCycles;
    const typeOnlyFileSet = new Set<string>();
    for (const cycle of typeOnlyCycles) {
      for (const n of cycle.nodes) typeOnlyFileSet.add(n);
    }

    return {
      repoName: report.repoName,
      targetPath: ctx.targetDir,
      truncated: report.truncated,
      totalFiles: report.summary.totalFiles,
      runtimeEdges: report.summary.runtimeEdges,
      typeOnlyEdges: report.summary.typeOnlyEdges,
      hasRuntimeCycles: runtimeCycles.length > 0,
      runtimeCycleCount: runtimeCycles.length,
      filesInRuntimeCycles: report.summary.filesInCycles,
      typeOnlyCycleCount: typeOnlyCycles.length,
      filesInTypeOnlyCycles: typeOnlyFileSet.size,
      runtimeCycles,
      typeOnlyCycles,
    };
  }

  private executeCheckRules(args: Record<string, unknown>): Record<string, unknown> {
    assertAllowedKeys(
      args,
      [
        'path',
        'configPath',
        'includeTests',
        'includeTypeCycles',
        'exclude',
        'extraIgnore',
        'maxCycles',
        'maxFileComplexity',
        'failOnWarnings',
        'maxFiles',
      ],
      'repoxray_check_rules',
    );

    const rawPath = requireNonEmptyString(args, 'path', 'repoxray_check_rules');
    const configPath = optionalNonEmptyString(args, 'configPath', 'repoxray_check_rules');
    const includeTests = optionalBoolean(args, 'includeTests', 'repoxray_check_rules');
    const includeTypeCycles = optionalBoolean(args, 'includeTypeCycles', 'repoxray_check_rules');
    const exclude = optionalStringArray(args, 'exclude', 'repoxray_check_rules');
    const extraIgnore = optionalStringArray(args, 'extraIgnore', 'repoxray_check_rules');
    const maxCycles = optionalInt(args, 'maxCycles', 0, 100000, 'repoxray_check_rules');
    const maxFileComplexity = optionalInt(args, 'maxFileComplexity', 1, 100000, 'repoxray_check_rules');
    const failOnWarnings = optionalBoolean(args, 'failOnWarnings', 'repoxray_check_rules') ?? true;
    const maxFiles = optionalInt(args, 'maxFiles', 1, 100000, 'repoxray_check_rules');

    const ctx = loadRepositoryContext({
      rawPath,
      baseCwd: this.cwd,
      configPath,
      extraIgnore,
      maxFiles,
    });

    const mergedConfig: RepoXrayConfig | undefined =
      ctx.config || maxCycles !== undefined || maxFileComplexity !== undefined
        ? {
            ...(ctx.config ?? {}),
            ...(maxCycles !== undefined ? { maxCycles } : {}),
            ...(maxFileComplexity !== undefined ? { maxFileComplexity } : {}),
          }
        : undefined;

    const report = analyzeOrThrow(ctx.inputFiles, [], {
      repoName: ctx.repoName,
      truncated: ctx.truncated,
      ...(mergedConfig ? { config: mergedConfig } : {}),
      ...(includeTests !== undefined ? { includeTests } : {}),
      ...(includeTypeCycles !== undefined ? { includeTypeCycles } : {}),
      ...(exclude && exclude.length > 0 ? { exclude } : {}),
    });

    const violations: RuleViolation[] = report.ruleViolations;
    const errorCount = violations.filter((v) => v.severity === 'error').length;
    const warningCount = violations.filter((v) => v.severity === 'warning').length;
    const failed = errorCount > 0 || (failOnWarnings && warningCount > 0);

    let maxObservedComplexity = 0;
    for (const node of report.nodes) {
      if (node.complexity > maxObservedComplexity) {
        maxObservedComplexity = node.complexity;
      }
    }

    return {
      repoName: report.repoName,
      targetPath: ctx.targetDir,
      status: failed ? 'FAIL' : 'PASS',
      passed: !failed,
      configFound: ctx.configSource !== null,
      configSource: ctx.configSource,
      failOnWarnings,
      summary: {
        totalFiles: report.summary.totalFiles,
        healthGrade: report.summary.healthGrade,
        healthScore: report.summary.healthScore,
        cycleCount: report.summary.cycleCount,
        typeOnlyCycleCount: report.summary.typeOnlyCycleCount,
        maxObservedComplexity,
        totalViolations: violations.length,
        errorCount,
        warningCount,
      },
      appliedRules: {
        forbidCount: mergedConfig?.forbid?.length ?? 0,
        allowOnlyCount: mergedConfig?.allowOnly?.length ?? 0,
        maxCycles: mergedConfig?.maxCycles ?? null,
        maxFileComplexity: mergedConfig?.maxFileComplexity ?? null,
      },
      violations,
    };
  }
}

export interface StdioMcpHandle {
  server: RepoXrayMcpServer;
  closed: Promise<void>;
  close: () => void;
}

/**
 * Starts the zero-dependency Stdio JSON-RPC 2.0 MCP server on the provided streams
 * (defaulting to process.stdin / process.stdout). Never opens any network port.
 */
export function startStdioMcpServer(options: StdioMcpOptions = {}): StdioMcpHandle {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const server = new RepoXrayMcpServer({
    cwd: options.cwd,
    serverVersion: options.serverVersion,
    maxFrameBytes: options.maxFrameBytes,
  });
  const decoder = new McpFrameDecoder(options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES);

  let closed = false;
  let resolveClosed!: () => void;
  const closedPromise = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const emitResponse = (response: JsonRpcResponse, mode: McpFrameMode): void => {
    if (closed) return;
    try {
      output.write(encodeMcpFrame(response, mode));
    } catch (err) {
      try {
        stderr.write(
          `[repoxray mcp] write error: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      } catch {
        // Ignore broken stderr pipe during shutdown
      }
    }
  };

  const processEvents = (events: DecodedFrameEvent[]): void => {
    for (const ev of events) {
      if (closed) break;
      if (ev.kind === 'error') {
        emitResponse(
          server.makeErrorResponse(
            null,
            ev.errorCode ?? JSONRPC_PARSE_ERROR,
            ev.errorMessage ?? 'Framing error',
          ),
          ev.mode,
        );
        continue;
      }
      if (ev.rawText !== undefined) {
        const resp = server.handleRawJsonMessage(ev.rawText);
        if (resp !== null) {
          emitResponse(resp, ev.mode);
        }
      }
    }
  };

  const onData = (chunk: Buffer | string): void => {
    if (closed) return;
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    processEvents(decoder.push(buf));
  };

  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    input.off('data', onData);
    input.off('end', onEnd);
    input.off('close', onClose);
    input.off('error', onError);
    resolveClosed();
  };

  const onEnd = (): void => {
    if (!closed) {
      processEvents(decoder.flush());
    }
    cleanup();
  };

  const onClose = (): void => {
    cleanup();
  };

  const onError = (err: Error): void => {
    try {
      stderr.write(`[repoxray mcp] stdin error: ${err.message}\n`);
    } catch {
      // Ignore broken stderr pipe
    }
    cleanup();
  };

  input.on('data', onData);
  input.on('end', onEnd);
  input.on('close', onClose);
  input.on('error', onError);

  return {
    server,
    closed: closedPromise,
    close: cleanup,
  };
}
