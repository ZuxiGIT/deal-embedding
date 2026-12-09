import jsvmhost from 'libjsvmhost.so';
import { GenerationConfig } from './GenerationTransport';

export interface GenerationContext {
  id: string;
}

export interface GenerationRequest {
  id: string;
}

export interface Experience {
  id: string;
  title: string;
  origin: string;
  attempts: number;
}

export interface Session {
  id: string;
}

export interface Source {
  deal: string;
  dealui: string;
}

export interface UiSnapshot {
  tree: Object;
  version: number;
  fault: string;
}

export interface SessionUpdate {
  snapshot: UiSnapshot;
  cursor: string;
}

export interface WireFieldJson {
  name: string;
  type: WireTypeJson;
  optional: boolean;
}

export interface WireTypeJson {
  kind: string;
  fields: WireFieldJson[];
  element: WireTypeJson | null;
  maximum: number;
  minimumNumber: number;
  maximumNumber: number;
}

// App-owned disclosure metadata, separate from handler/declaration registration.
export interface CapabilityParameter {
  name: string;
  type: WireTypeJson;
}

export interface CapabilityFunction {
  name: string;
  description: string;
  parameters: CapabilityParameter[];
  result: WireTypeJson;
}

export interface CapabilityContract {
  module: string;
  description: string;
  version: number;
  functions: CapabilityFunction[];
}

export class WireField {
  name: string;
  type: WireType;
  optional: boolean;

  constructor(name: string, type: WireType, optional: boolean) {
    this.name = name;
    this.type = type;
    this.optional = optional;
  }

  json(): WireFieldJson {
    return { name: this.name, type: this.type.json(), optional: this.optional };
  }
}

export class WireType {
  kind: string;
  fields: WireField[];
  element: WireType | null;
  maximum: number;
  minimumNumber: number;
  maximumNumber: number;

  constructor(kind: string, fields: WireField[], element: WireType | null,
    maximum: number, minimumNumber: number, maximumNumber: number) {
    this.kind = kind;
    this.fields = fields;
    this.element = element;
    this.maximum = maximum;
    this.minimumNumber = minimumNumber;
    this.maximumNumber = maximumNumber;
  }

  json(): WireTypeJson {
    return {
      kind: this.kind,
      fields: this.fields.map((f: WireField) => f.json()),
      element: this.element === null ? null : this.element.json(),
      maximum: this.maximum,
      minimumNumber: this.minimumNumber,
      maximumNumber: this.maximumNumber
    };
  }
}

export class ProtocolFailure extends Error {
  code: string;

  constructor(name: string, code: string, message: string) {
    super(message);
    this.name = name;
    this.code = code;
  }
}

interface BridgeEnvelope {
  ok: boolean;
  value: Object;
  code: string;
  message: string;
}

export class ApplicationProtocol {
  private sync(name: string, argsJson: string): string {
    return jsvmhost.sync(name, argsJson);
  }

  private asyncCall(name: string, argsJson: string): Promise<string> {
    return jsvmhost.async(name, argsJson);
  }

  registerDeclarations(declsJson: string): string {
    return jsvmhost.registerDeclarations(declsJson);
  }

  private value(raw: string, name: string): Object {
    const envelope = JSON.parse(raw) as BridgeEnvelope;
    if (envelope.ok === true) return envelope.value;
    throw new ProtocolFailure(name, envelope.code, envelope.message);
  }

  private async asyncValue(raw: Promise<string>, name: string): Promise<Object> {
    const envelope = JSON.parse(await raw) as BridgeEnvelope;
    if (envelope.ok === true) return envelope.value;
    throw new ProtocolFailure(name, envelope.code, envelope.message);
  }

  // Host-local setup: enqueue one immutable payload, including during cold boot.
  // The worker snapshots, issues the request and captures exactly this config.
  prepareGeneration(schema: WireType, contextJson: string, title: string, intent: string, config: GenerationConfig): Promise<GenerationRequest> {
    return this.asyncValue(this.asyncCall('prepareGeneration',
      JSON.stringify([schema.json(), contextJson, title, intent, config])), 'prepareGeneration') as Promise<GenerationRequest>;
  }

  snapshot(schema: WireType, json: string): GenerationContext {
    return this.value(this.sync('snapshot', JSON.stringify([schema.json(), json])), 'snapshot') as GenerationContext;
  }

  request(title: string, intent: string, context: GenerationContext, config: GenerationConfig): GenerationRequest {
    return this.value(this.sync('request', JSON.stringify([title, intent, context.id, config])), 'request') as GenerationRequest;
  }

  generate(request: GenerationRequest): Promise<Experience> {
    return this.asyncValue(this.asyncCall('generate', JSON.stringify([request.id])), 'generate') as Promise<Experience>;
  }

  cancelGeneration(request: GenerationRequest): Promise<void> {
    return this.asyncValue(this.asyncCall('cancelGeneration', JSON.stringify([request.id])),
      'cancelGeneration').then(() => {});
  }

  cancel(request: GenerationRequest): void {
    this.value(this.sync('cancel', JSON.stringify([request.id])), 'cancel');
  }

  load(title: string, source: Source): Promise<Experience> {
    return this.asyncValue(this.asyncCall('load', JSON.stringify([title, source.deal, source.dealui])), 'load') as Promise<Experience>;
  }

  source(experience: Experience): Source {
    return this.value(this.sync('source', JSON.stringify([experience.id])), 'source') as Source;
  }

  release(experience: Experience): void {
    this.value(this.sync('release', JSON.stringify([experience.id])), 'release');
  }

  run(experience: Experience): Promise<Session> {
    return this.asyncValue(this.asyncCall('run', JSON.stringify([experience.id])), 'run') as Promise<Session>;
  }

  next(session: Session, cursor: string): Promise<SessionUpdate> {
    return this.asyncValue(this.asyncCall('next', JSON.stringify([session.id, cursor])), 'next') as Promise<SessionUpdate>;
  }

  dispatch(session: Session, slot: number, payload: string | null): Promise<void> {
    return this.asyncValue(this.asyncCall('dispatch', JSON.stringify([session.id, slot, payload])), 'dispatch').then(() => {});
  }

  published(session: Session, version: number): void {
    this.value(this.sync('published', JSON.stringify([session.id, version])), 'published');
  }

  close(session: Session): Promise<void> {
    return this.asyncValue(this.asyncCall('close', JSON.stringify([session.id])), 'close').then(() => {});
  }

  saved(): Experience[] {
    return this.value(this.sync('saved', JSON.stringify([])), 'saved') as Experience[];
  }

  forget(experience: Experience): Promise<void> {
    return this.asyncValue(this.asyncCall('forget', JSON.stringify([experience.id])), 'forget').then(() => {});
  }

  // Publish the complete host-approved metadata snapshot before issuing requests.
  // This operation neither registers executable providers nor grants access.
  async publishCatalogue(contracts: CapabilityContract[]): Promise<void> {
    const json: string = JSON.stringify(contracts);
    await this.asyncValue(this.asyncCall('publishCatalogue', json), 'publishCatalogue');
  }

  refresh(): Promise<CapabilityContract[]> {
    return this.asyncValue(this.asyncCall('refresh', JSON.stringify([])), 'refresh') as Promise<CapabilityContract[]>;
  }

  grant(moduleName: string): void {
    this.value(this.sync('grant', JSON.stringify([moduleName])), 'grant');
  }

  revoke(moduleName: string): void {
    this.value(this.sync('revoke', JSON.stringify([moduleName])), 'revoke');
  }
}
