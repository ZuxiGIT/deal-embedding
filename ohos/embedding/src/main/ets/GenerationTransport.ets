import taskpool from '@ohos.taskpool';
import { appendViewNodesTask } from './syntax/AppendViewNodesTask';

// The compiler owns stage selection, ask accounting and repair policy.
export interface GenerationDispatch {
  operation: string;
  stage: string;
  ask: number;
  input: string;
  previous: string;
  diagnostics: string;
  maxTokens: number;
  thinking: boolean;
  questions: string;
}

export interface GenerationResponse {
  content: string;
  finish: string;
  refusal: string;
}

export interface GenerationTransport {
  dispatch(request: GenerationDispatch): Promise<GenerationResponse>;
}

export interface GenerationConfig {
  target: string;
  clockIntervalMs: number;
  clockToleranceMs: number;
}

export class GenerationTransportFailure extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

interface GenerationFailureWire {
  code: string;
  message: string;
}

interface AppendViewNodesInput {
  source: string;
  nodes: string;
}

interface GenerationOp {
  owner: string;
  ticket: string;
  module: string;
  function: string;
  args: Object[];
}

// Native owns tickets through dispatch and settlement. The handler keeps only
// a physical task count; each completion uses its captured owner/ticket.
export class GenerationHandler {
  private readonly transport: GenerationTransport;
  private readonly issue: () => string;
  private readonly deliver: (owner: string, ticket: string, json: string) => boolean;
  private static readonly MAX_WIRE_UNITS: number = 512 * 1024;
  // Bound physical tasks even when cancellation retires their native tickets.
  private static readonly MAX_APPEND_TASKS: number = 8;
  private appendTasks: number = 0;

  constructor(transport: GenerationTransport, issue: () => string,
    deliver: (owner: string, ticket: string, json: string) => boolean) {
    this.transport = transport;
    this.issue = issue;
    this.deliver = deliver;
  }

  async handle(owner: string, ticket: string, json: string): Promise<void> {
    // Correlation is supplied separately by the native ticket ledger even if
    // the JSON envelope cannot be parsed. Never trust IDs in the body instead.
    let reply: string;
    let fallbackCode: string = 'BAD_REQUEST';
    try {
      if (json.length > GenerationHandler.MAX_WIRE_UNITS) {
        throw new GenerationTransportFailure('LIMIT', 'Generation request exceeds transport bound');
      }
      const op: GenerationOp = JSON.parse(json) as GenerationOp;
      if (op === null || typeof op !== 'object' || op.owner !== owner || op.ticket !== ticket || !Array.isArray(op.args)) {
        throw new GenerationTransportFailure('BAD_REQUEST', 'Invalid generation operation envelope');
      }
      if (op.module === 'embedding/construction-identity' && op.function === 'issue' && op.args.length === 0) {
        fallbackCode = 'HOST_FAILED';
        const identity: string = this.issue();
        if (typeof identity !== 'string' || identity.length === 0) {
          throw new GenerationTransportFailure('HOST_FAILED', 'Generation identity unavailable');
        }
        reply = JSON.stringify({ ok: true, value: identity });
      } else if (op.module === 'embedding/inference' && op.function === 'dispatch') {
        const request: GenerationDispatch = this.request(op.args);
        fallbackCode = 'TRANSPORT_FAILED';
        const result: GenerationResponse = await this.transport.dispatch(request);
        fallbackCode = 'BAD_RESPONSE';
        reply = JSON.stringify({ ok: true, value: this.response(result) });
        if (reply.length > GenerationHandler.MAX_WIRE_UNITS) {
          throw new GenerationTransportFailure('LIMIT', 'Generation response exceeds transport bound');
        }
      } else if (op.module === 'embedding/fragment-syntax' && op.function === 'appendViewNodes') {
        fallbackCode = 'HOST_FAILED';
        const input: AppendViewNodesInput = this.appendInput(op.args);
        const value: string = await this.appendViewNodes(input);
        reply = JSON.stringify({ ok: true, value: value });
        if (reply.length > GenerationHandler.MAX_WIRE_UNITS) {
          throw new GenerationTransportFailure('LIMIT', 'Generation response exceeds transport bound');
        }
      } else {
        throw new GenerationTransportFailure('UNSUPPORTED_MECHANISM', 'Unissued generation mechanism');
      }
    } catch (error) {
      const classified: GenerationTransportFailure | undefined = error instanceof GenerationTransportFailure ? error : undefined;
      const code: string = classified !== undefined && /^[A-Z][A-Z0-9_]{0,63}$/.test(classified.code) ?
        classified.code : fallbackCode;
      const message: string = classified !== undefined ? classified.message.slice(0, 2048) : 'Generation mechanism failed';
      const failure: GenerationFailureWire = { code: code, message: message };
      reply = JSON.stringify({ ok: false, error: failure });
    }
    this.deliver(owner, ticket, reply);
  }

  private appendInput(args: Object[]): AppendViewNodesInput {
    if (args.length !== 1 || typeof args[0] !== 'string') {
      throw new GenerationTransportFailure('BAD_REQUEST', 'Expected one appendViewNodes JSON string');
    }
    const json: string = args[0] as string;
    const invalid: string = 'Expected appendViewNodes source and nodes strings';
    // JSON.parse collapses duplicate keys. Count member separators outside
    // strings before parsing; this carrier is a single flat object.
    let quoted: boolean = false;
    let members: number = 0;
    let open: number = 0;
    for (let i: number = 0; i < json.length; i++) {
      const unit: string = json.charAt(i);
      if (unit === '"') {
        quoted = !quoted;
      } else if (quoted) {
        if (unit === '\\') i++;
      } else if (unit === ':') {
        members++;
      } else if (unit === '{') {
        open++;
        if (open > 1) throw new GenerationTransportFailure('BAD_REQUEST', invalid);
      } else if (unit === '[') {
        throw new GenerationTransportFailure('BAD_REQUEST', invalid);
      }
    }
    if (members !== 2) throw new GenerationTransportFailure('BAD_REQUEST', invalid);
    let input: AppendViewNodesInput;
    try {
      input = JSON.parse(json) as AppendViewNodesInput;
    } catch (error) {
      if (error instanceof SyntaxError) throw new GenerationTransportFailure('BAD_REQUEST', invalid);
      throw error as Error;
    }
    if (input === null || typeof input !== 'object' || Object.keys(input).length !== 2 ||
      typeof input.source !== 'string' || typeof input.nodes !== 'string') {
      throw new GenerationTransportFailure('BAD_REQUEST', invalid);
    }
    return input;
  }

  private async appendViewNodes(input: AppendViewNodesInput): Promise<string> {
    if (this.appendTasks >= GenerationHandler.MAX_APPEND_TASKS) {
      throw new GenerationTransportFailure('LIMIT', 'Too many pending append tasks');
    }
    this.appendTasks++;
    try {
      const result: Object = await taskpool.execute(appendViewNodesTask, input.source, input.nodes);
      if (!Array.isArray(result)) {
        throw new GenerationTransportFailure('BAD_RESPONSE', 'Invalid append task result');
      }
      const values: string[] = result as string[];
      if (values.length !== 2 || typeof values[1] !== 'string') {
        throw new GenerationTransportFailure('BAD_RESPONSE', 'Invalid append task result');
      }
      if (values[0] === 'FRAGMENT_SYNTAX') {
        throw new GenerationTransportFailure('FRAGMENT_SYNTAX', values[1]);
      }
      if (values[0] !== 'OK') {
        throw new GenerationTransportFailure('BAD_RESPONSE', 'Invalid append task result');
      }
      return values[1];
    } finally {
      this.appendTasks--;
    }
  }

  private request(args: Object[]): GenerationDispatch {
    if (!Array.isArray(args) || args.length !== 1) {
      throw new GenerationTransportFailure('BAD_REQUEST', 'Invalid generation dispatch arity');
    }
    const request: GenerationDispatch = args[0] as GenerationDispatch;
    if (request === null || typeof request !== 'object' || Object.keys(request).length !== 9 ||
      typeof request.operation !== 'string' || request.operation.length === 0 ||
      typeof request.stage !== 'string' || request.stage.length === 0 ||
      !Number.isSafeInteger(request.ask) || request.ask <= 0 ||
      typeof request.input !== 'string' || typeof request.previous !== 'string' ||
      typeof request.diagnostics !== 'string' || !Number.isSafeInteger(request.maxTokens) || request.maxTokens <= 0 ||
      typeof request.thinking !== 'boolean' || typeof request.questions !== 'string') {
      throw new GenerationTransportFailure('BAD_REQUEST', 'Invalid generation dispatch request');
    }
    return request;
  }

  private response(result: GenerationResponse): GenerationResponse {
    if (result === null || result === undefined || typeof result !== 'object' || Array.isArray(result) ||
      Object.keys(result).length !== 3 || !Object.keys(result).includes('content') ||
      !Object.keys(result).includes('finish') || !Object.keys(result).includes('refusal')) {
      throw new GenerationTransportFailure('BAD_RESPONSE', 'Invalid generation dispatch response');
    }
    const content: string = result.content;
    const finish: string = result.finish;
    const refusal: string = result.refusal;
    if (typeof content !== 'string' || typeof finish !== 'string' || typeof refusal !== 'string') {
      throw new GenerationTransportFailure('BAD_RESPONSE', 'Invalid generation dispatch response');
    }
    return { content: content, finish: finish, refusal: refusal };
  }
}
