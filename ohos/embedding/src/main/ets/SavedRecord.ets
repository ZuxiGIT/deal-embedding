// Internal version-1 compatibility metadata, following Android SavedRecord.kt.
// This is not a state checkpoint, proof of admission, or a restoration API.
export class SavedIdentity {
  readonly packVersion: string;
  readonly packDigest: string;
  readonly compilerVersions: string[];
  readonly compilerDigests: string[];
  readonly contracts: string;

  constructor(packVersion: string, packDigest: string, compilerVersions: string[],
    compilerDigests: string[], contracts: string) {
    this.packVersion = packVersion;
    this.packDigest = packDigest;
    this.compilerVersions = compilerVersions.slice();
    this.compilerDigests = compilerDigests.slice();
    this.contracts = contracts;
  }
}

export class SavedRequest {
  readonly title: string;
  readonly intent: string;
  readonly contextSchema: string;
  readonly context: string;

  constructor(title: string, intent: string, contextSchema: string, context: string) {
    this.title = title;
    this.intent = intent;
    this.contextSchema = contextSchema;
    this.context = context;
  }
}

export class SavedRecordFailure extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const RECORD_VERSION: number = 1;
const INCOMPATIBLE: string = 'INCOMPATIBLE_SOURCE';
const ADMISSION_PACK: string = 'ADMISSION_PACK';

function equalStrings(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  for (let i: number = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

export class SavedRecord {
  readonly request: SavedRequest | null;
  readonly identity: SavedIdentity;

  constructor(request: SavedRequest | null, identity: SavedIdentity) {
    this.request = request;
    this.identity = identity;
  }

  // The caller must supply the complete shipped identity independently.
  // As on the JVM, equality does not establish whether either identity is
  // trusted or whether a pair can run.
  incompatibility(shipped: SavedIdentity): string | null {
    const saved: SavedIdentity = this.identity;
    if (saved.packVersion !== shipped.packVersion) {
      return 'pack version ' + (saved.packVersion.length === 0 ? 'unrecorded' : saved.packVersion) +
        ' differs from the shipped ' + shipped.packVersion;
    }
    if (saved.packDigest !== shipped.packDigest) return 'saved source pack digest differs from the shipped pack';
    if (!equalStrings(saved.compilerVersions, shipped.compilerVersions)) {
      return 'saved source compiler pack versions differ from the shipped vocabulary';
    }
    if (!equalStrings(saved.compilerDigests, shipped.compilerDigests)) {
      return 'saved source compiler pack digests differ from the shipped vocabulary';
    }
    if (saved.contracts !== shipped.contracts) return 'saved source contract identity differs from the accepted contracts';
    return null;
  }
}

function objectValue(value: Object | null | undefined): Record<string, Object | null> | null {
  if (value === null || value === undefined || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, Object | null>;
}

// The supported wire domain is ordinary JVM-produced JSON: string fields,
// string arrays, numeric version 1. Missing/null scalars and missing/non-array
// lists retain the JVM's defaults. Do not imitate org.json's undocumented
// coercions of other JSON scalar/object types into identity or request text.
function text(value: Object | null | undefined, code: string): string {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string') throw new SavedRecordFailure(code, 'Saved compatibility field is not a string');
  return value;
}

function strings(value: Object | null | undefined, code: string): string[] {
  if (!Array.isArray(value)) return [];
  const raw: Object[] = value as Object[];
  const result: string[] = [];
  for (let i: number = 0; i < raw.length; i++) {
    const item: Object = raw[i];
    if (typeof item !== 'string') {
      throw new SavedRecordFailure(code, 'Saved compiler metadata contains a non-string entry');
    }
    result.push(item);
  }
  return result;
}

class RecordWire {
  readonly version: number = RECORD_VERSION;
  readonly identity: SavedIdentity;
  readonly request: SavedRequest | undefined;

  constructor(identity: SavedIdentity, request: SavedRequest | undefined) {
    this.identity = identity;
    this.request = request;
  }
}

// Bound the input to JSON.parse and output of JSON.stringify in UTF-16 code
// units, independently of any later file byte bound. Before stringifying,
// count all string units and list entries to bound intermediate allocations
// (JSON escaping can expand the result by a constant factor).
class RecordBudget {
  private remaining: number;

  constructor(maximumUnits: number) {
    this.remaining = maximumUnits;
  }

  addText(value: string, code: string): void {
    this.remaining -= value.length + 2; // at least the surrounding quotes
    if (this.remaining < 0) throw new SavedRecordFailure(code, 'Saved compatibility metadata exceeds text bound');
  }

  addStrings(values: string[], code: string): void {
    // Even an empty string entry requires two code units in JSON.
    if (values.length > this.remaining / 2) {
      throw new SavedRecordFailure(code, 'Saved compatibility metadata exceeds text bound');
    }
    for (let i: number = 0; i < values.length; i++) this.addText(values[i], code);
  }
}

// The trusted caller chooses a finite positive text bound. The codec never
// reads a manifest/file itself, hashes contracts, or looks up shipped facts.
export class SavedRecordCodec {
  private readonly maximumUnits: number;

  constructor(maximumUnits: number) {
    if (!Number.isSafeInteger(maximumUnits) || maximumUnits <= 0) {
      throw new SavedRecordFailure(INCOMPATIBLE, 'Invalid saved compatibility text bound');
    }
    this.maximumUnits = maximumUnits;
  }

  private checkLength(value: string, code: string): void {
    if (value.length > this.maximumUnits) {
      throw new SavedRecordFailure(code, 'Saved compatibility metadata exceeds text bound');
    }
  }

  private checkIdentity(identity: SavedIdentity, budget: RecordBudget, code: string): void {
    budget.addText(identity.packVersion, code);
    budget.addText(identity.packDigest, code);
    budget.addStrings(identity.compilerVersions, code);
    budget.addStrings(identity.compilerDigests, code);
    budget.addText(identity.contracts, code);
  }

  encode(record: SavedRecord): string {
    const identity: SavedIdentity = record.identity;
    const request: SavedRequest | null = record.request;
    const budget: RecordBudget = new RecordBudget(this.maximumUnits);
    this.checkIdentity(identity, budget, INCOMPATIBLE);
    if (request !== null) {
      budget.addText(request.title, INCOMPATIBLE);
      budget.addText(request.intent, INCOMPATIBLE);
      budget.addText(request.contextSchema, INCOMPATIBLE);
      budget.addText(request.context, INCOMPATIBLE);
    }
    // Project only the JVM record fields; never serialize source, state,
    // permissions or other properties attached to a caller's object.
    const wire: RecordWire = new RecordWire(new SavedIdentity(identity.packVersion, identity.packDigest,
      identity.compilerVersions, identity.compilerDigests, identity.contracts), request === null ? undefined :
      new SavedRequest(request.title, request.intent, request.contextSchema, request.context));
    const encoded: string = JSON.stringify(wire);
    this.checkLength(encoded, INCOMPATIBLE);
    return encoded;
  }

  decode(value: string): SavedRecord {
    this.checkLength(value, INCOMPATIBLE);
    let root: Record<string, Object | null> | null;
    try {
      root = objectValue(JSON.parse(value) as Object | null);
    } catch (_) {
      root = null;
    }
    if (root === null) throw new SavedRecordFailure(INCOMPATIBLE, 'Saved record is unreadable: it is not JSON');
    if (root['version'] !== RECORD_VERSION) {
      throw new SavedRecordFailure(INCOMPATIBLE, 'Saved record is incompatible: unknown saved-record version');
    }
    const raw: Record<string, Object | null> | null = objectValue(root['identity']);
    if (raw === null) {
      throw new SavedRecordFailure(INCOMPATIBLE,
        'Saved record is incompatible: it records no compiler, pack and contract identity');
    }
    const identity: SavedIdentity = new SavedIdentity(text(raw['packVersion'], INCOMPATIBLE),
      text(raw['packDigest'], INCOMPATIBLE), strings(raw['compilerVersions'], INCOMPATIBLE),
      strings(raw['compilerDigests'], INCOMPATIBLE), text(raw['contracts'], INCOMPATIBLE));
    const saved: Record<string, Object | null> | null = objectValue(root['request']);
    const request: SavedRequest | null = saved === null ? null : new SavedRequest(text(saved['title'], INCOMPATIBLE),
      text(saved['intent'], INCOMPATIBLE), text(saved['contextSchema'], INCOMPATIBLE), text(saved['context'], INCOMPATIBLE));
    return new SavedRecord(request, identity);
  }

  // Read precisely the JVM manifest identity keys, not imports, providers,
  // package provenance or the currently installed vocabulary. The contracts
  // identity is the explicit caller input, not a value from this manifest.
  savedIdentity(manifestJson: string, contracts: string): SavedIdentity {
    this.checkLength(manifestJson, ADMISSION_PACK);
    this.checkLength(contracts, ADMISSION_PACK);
    let manifest: Record<string, Object | null> | null;
    try {
      manifest = objectValue(JSON.parse(manifestJson) as Object | null);
    } catch (_) {
      manifest = null;
    }
    if (manifest === null) throw new SavedRecordFailure(ADMISSION_PACK, 'Compiled pair records no issued pack identity');
    const version: string = text(manifest['issuedPackVersion'], ADMISSION_PACK);
    const digest: string = text(manifest['issuedPackDigest'], ADMISSION_PACK);
    if (version.length === 0 || digest.length === 0) {
      throw new SavedRecordFailure(ADMISSION_PACK, 'Compiled pair records no issued pack identity');
    }
    const identity: SavedIdentity = new SavedIdentity(version, digest, strings(manifest['packVersions'], ADMISSION_PACK),
      strings(manifest['packDigests'], ADMISSION_PACK), contracts);
    this.checkIdentity(identity, new RecordBudget(this.maximumUnits), ADMISSION_PACK);
    return identity;
  }
}
