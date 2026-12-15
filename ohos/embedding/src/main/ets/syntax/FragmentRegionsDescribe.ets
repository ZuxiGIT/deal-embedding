import {
  StatementNode, ExportDeclaration, ClassDeclaration, FunctionDeclaration,
  ImportDeclaration, VariableDeclaration, TypeNode, ExpressionNode
} from '../deal-compiler/ast/nodes';
import { TokenType } from '../deal-compiler/ast/token-type';
import { CompilerDiagnostic } from '../deal-compiler/diagnostics/compiler-diagnostic';
import { DiagnosticCode } from '../deal-compiler/diagnostics/diagnostic-code';
import { DiagnosticResponsibility } from '../deal-compiler/diagnostics/diagnostic-classification';
import { DiagnosticExcerpt } from '../deal-compiler/diagnostics/diagnostic-excerpt';
import { DiagnosticNote, DiagnosticRange, RangeOrigin } from '../deal-compiler/diagnostics/range';
import { Lexer, SyntaxTokenEnvelope } from '../deal-compiler/lexer/lexer';
import { SyntaxSource } from '../deal-compiler/parser/syntax-source';
import { spellType } from '../deal-compiler/parser/type-spelling';

/** A parse failure the compiler evidenced about the supplied fragment source. */
export class FragmentSyntaxDiagnostic extends Error {}

/** A failure of the mechanism or its compiler context, never source repair evidence. */
export class FragmentSyntaxFault extends Error {}

export class ClassFieldFact {
  readonly name: string;
  readonly type: string;
  readonly optional: boolean;

  constructor(name: string, type: string, optional: boolean) {
    this.name = name;
    this.type = type;
    this.optional = optional;
  }
}

export class ClassFact {
  readonly name: string;
  readonly exported: boolean;
  readonly fields: ClassFieldFact[];

  constructor(name: string, exported: boolean, fields: ClassFieldFact[]) {
    this.name = name;
    this.exported = exported;
    this.fields = fields;
  }
}

export class ImportFact {
  readonly alias: string;
  readonly module: string;

  constructor(alias: string, module: string) {
    this.alias = alias;
    this.module = module;
  }
}

export class ParameterFact {
  readonly name: string;
  readonly type: string;

  constructor(name: string, type: string) {
    this.name = name;
    this.type = type;
  }
}

export class FunctionFact {
  readonly name: string;
  readonly exported: boolean;
  readonly async: boolean;
  readonly result: string;
  readonly parameters: ParameterFact[];

  constructor(name: string, exported: boolean, isAsync: boolean, result: string,
              parameters: ParameterFact[]) {
    this.name = name;
    this.exported = exported;
    this.async = isAsync;
    this.result = result;
    this.parameters = parameters;
  }
}

export class FieldFact {
  readonly name: string;
  readonly type: string;
  readonly initial: string;

  constructor(name: string, type: string, initial: string) {
    this.name = name;
    this.type = type;
    this.initial = initial;
  }
}

export class DealRegionFacts {
  readonly classes: ClassFact[];
  readonly imports: ImportFact[];
  readonly functions: FunctionFact[];
  readonly fields: FieldFact[];

  constructor(classes: ClassFact[], imports: ImportFact[], functions: FunctionFact[],
              fields: FieldFact[]) {
    this.classes = classes;
    this.imports = imports;
    this.functions = functions;
    this.fields = fields;
  }
}

// Canonical plain-text diagnostic form, matching deal.diagnostics.DiagnosticFormatter.
function diagnosticRange(range: DiagnosticRange): string {
  return range.file + ':' + range.startLine + ':' + range.startColumn + '-'
    + range.endLine + ':' + range.endColumn;
}

function formatDiagnostic(diagnostic: CompilerDiagnostic): string {
  let text: string = diagnosticRange(diagnostic.range) + ': '
    + diagnostic.severity.toUpperCase() + ' ' + diagnostic.code + ': '
    + diagnostic.message + ' [span ' + diagnostic.range.scalarLength + ']';
  for (let i: number = 0; i < diagnostic.notes.length; i++) {
    const note: DiagnosticNote = diagnostic.notes[i];
    text += '\n    note: ' + note.message;
    if (note.range !== null) {
      text += ' (at ' + diagnosticRange(note.range) + ', span ' + note.range.scalarLength + ')';
    }
  }
  return text;
}

function formatDiagnostics(diagnostics: CompilerDiagnostic[]): string {
  const parts: string[] = [];
  for (let i: number = 0; i < diagnostics.length; i++) {
    parts.push(formatDiagnostic(diagnostics[i]));
  }
  return '[' + parts.join(', ') + ']';
}

function excerptKey(excerpt: DiagnosticExcerpt): string {
  return JSON.stringify([
    excerpt.text, excerpt.startScalarOffset, excerpt.endScalarOffset,
    excerpt.sourceLength, excerpt.omittedBefore, excerpt.omittedAfter,
    excerpt.primaryTruncated
  ]);
}

function excerpt(file: string, source: string, range: DiagnosticRange): string {
  const retained: DiagnosticExcerpt | null = DiagnosticExcerpt.fromSource(file, source, range);
  if (retained === null) return '';
  return '\nSOURCE ' + file + ' UTF-16 [' + retained.startScalarOffset + ','
    + retained.endScalarOffset + ')\n' + retained.text;
}

function sourceRange(file: string, start: number, end: number): DiagnosticRange {
  return new DiagnosticRange(file, 1 as number, 1 as number, 1 as number, 1 as number,
    start, end, end - start, RangeOrigin.SOURCE);
}

function tokenRange(file: string, token: SyntaxTokenEnvelope): DiagnosticRange {
  const length: number = token.end - token.start;
  return new DiagnosticRange(file, token.line, token.column, token.line,
    token.column + length, token.start, token.end, length, RangeOrigin.SOURCE);
}

// Mirrors FragmentSyntax.evidence: only a diagnostic the producer attributes
// to this supplied source is repair evidence; the rest are mechanism faults.
function evidence(diagnostics: CompilerDiagnostic[], supplied: string, message: string): never {
  for (let i: number = 0; i < diagnostics.length; i++) {
    const diagnostic: CompilerDiagnostic = diagnostics[i];
    if (diagnostic.severity !== 'error') continue;
    const file: string = diagnostic.range.file;
    if (file.length !== 0 && file !== supplied) {
      throw new FragmentSyntaxFault(message);
    }
    const registered = DiagnosticCode.fromCode(diagnostic.code);
    const classification = registered === null ? null : registered.classification();
    if (file.length !== 0 && classification !== null
        && classification.responsibility !== DiagnosticResponsibility.SOURCE_CONTRACT) {
      throw new FragmentSyntaxFault(message);
    }
  }
  throw new FragmentSyntaxDiagnostic(message);
}

// Mirrors FragmentSyntax.parse for one supplied region. The pinned ArkTS
// SyntaxSource owns lexer and parser diagnostics for the exact authored text.
function parseSyntax(source: string, file: string): SyntaxSource {
  const parsed: SyntaxSource = SyntaxSource.parse(source, file);
  const diagnostics: CompilerDiagnostic[] = parsed.diagnostics();
  if (diagnostics.length !== 0) {
    let failure: string = 'Invalid fragment syntax: ' + formatDiagnostics(diagnostics);
    const retained: Set<string> = new Set<string>();
    for (let i: number = 0; i < diagnostics.length; i++) {
      const diagnostic: CompilerDiagnostic = diagnostics[i];
      if (diagnostic.facts !== null && diagnostic.facts !== undefined) {
        for (let j: number = 0; j < diagnostic.facts.guidance.length; j++) {
          failure += '\nGUIDANCE ' + diagnostic.code + ': ' + diagnostic.facts.guidance[j];
        }
      }
      const retainedExcerpt: DiagnosticExcerpt | null =
        DiagnosticExcerpt.fromSource(file, source, diagnostic.range);
      if (retainedExcerpt !== null) {
        const key: string = excerptKey(retainedExcerpt);
        if (!retained.has(key)) {
          retained.add(key);
          failure += '\nSOURCE ' + file + ' UTF-16 [' + retainedExcerpt.startScalarOffset
            + ',' + retainedExcerpt.endScalarOffset + ')\n' + retainedExcerpt.text;
        }
      }
    }
    evidence(diagnostics, file, failure);
  }
  return parsed;
}

// Java String.isBlank: Character.isWhitespace over the supplied text. JS trim
// differs on non-breaking spaces and U+FEFF, so keep the canonical predicate.
function isJavaWhitespace(unit: number): boolean {
  return (unit >= 0x09 && unit <= 0x0d)
    || (unit >= 0x1c && unit <= 0x20)
    || unit === 0x1680
    || (unit >= 0x2000 && unit <= 0x2006)
    || (unit >= 0x2008 && unit <= 0x200a)
    || unit === 0x2028 || unit === 0x2029
    || unit === 0x205f || unit === 0x3000;
}

function isBlank(text: string): boolean {
  for (let i: number = 0; i < text.length; i++) {
    if (!isJavaWhitespace(text.charCodeAt(i))) return false;
  }
  return true;
}

/** Compiler-parsed DEAL region facts: classes, imports, functions and fields only. */
export class FragmentRegionsDescribe {
  private constructor() {}

  public static describe(classes: string, fields: string, functions: string): DealRegionFacts {
    const declared: ClassFact[] = [];
    const imports: ImportFact[] = [];
    const callable: FunctionFact[] = [];
    const state: FieldFact[] = [];
    const regions: string[] = ['classes', 'functions'];
    for (let regionIndex: number = 0; regionIndex < regions.length; regionIndex++) {
      const region: string = regions[regionIndex];
      const source: string = region === 'classes' ? classes : functions;
      const file: string = region + '.fragment.deal';
      const program = parseSyntax(source, file).parsed.program;
      for (let i: number = 0; i < program.statements.length; i++) {
        const statement: StatementNode = program.statements[i];
        const exported: boolean = statement instanceof ExportDeclaration;
        const node: StatementNode = exported
          ? (statement as ExportDeclaration).declaration : statement;
        if (node instanceof ClassDeclaration) {
          const fieldsFacts: ClassFieldFact[] = [];
          for (let j: number = 0; j < node.fields.length; j++) {
            const field = node.fields[j];
            fieldsFacts.push(new ClassFieldFact(field.name, spellType(field.type), field.optional));
          }
          declared.push(new ClassFact(node.name, exported, fieldsFacts));
        } else if (node instanceof FunctionDeclaration) {
          const parameters: ParameterFact[] = [];
          for (let j: number = 0; j < node.params.length; j++) {
            const parameter = node.params[j];
            parameters.push(new ParameterFact(parameter.name,
              spellType(parameter.type as TypeNode)));
          }
          callable.push(new FunctionFact(node.name, exported, node.isAsync,
            spellType(node.returnType), parameters));
        } else if (node instanceof ImportDeclaration) {
          imports.push(new ImportFact(node.alias, node.modulePath));
        } else {
          throw new FragmentSyntaxDiagnostic(
            'Custom declaration region contains executable top-level syntax'
            + excerpt(file, source, statement.span.range()));
        }
      }
    }

    const fieldFile: string = 'fields.fragment.deal';
    const lexed = Lexer.scanSyntax(fields, fieldFile);
    if (lexed.diagnostics.length !== 0) {
      let invalid: string = 'Invalid field syntax: ' + formatDiagnostics(lexed.diagnostics);
      for (let i: number = 0; i < lexed.diagnostics.length; i++) {
        invalid += excerpt(fieldFile, fields, lexed.diagnostics[i].range);
      }
      throw new FragmentSyntaxDiagnostic(invalid);
    }
    let depth: number = 0;
    let start: number = 0;
    for (let i: number = 0; i < lexed.envelopes.length; i++) {
      const token: SyntaxTokenEnvelope = lexed.envelopes[i];
      if (token.type === TokenType.LBRACE || token.type === TokenType.LPAREN
          || token.type === TokenType.LBRACKET) {
        depth++;
      } else if (token.type === TokenType.RBRACE || token.type === TokenType.RPAREN
          || token.type === TokenType.RBRACKET) {
        depth--;
      }
      if (depth < 0) {
        throw new FragmentSyntaxDiagnostic('Unbalanced field syntax'
          + excerpt(fieldFile, fields, tokenRange(fieldFile, token)));
      }
      if (token.type === TokenType.SEMICOLON && depth === 0) {
        const fieldStart: number = start;
        const fieldEnd: number = token.end;
        const field: string = fields.substring(fieldStart, fieldEnd);
        start = fieldEnd;
        const fieldSource: string = 'let ' + field;
        const parsedField: SyntaxSource = parseSyntax(fieldSource, fieldFile);
        const statements: StatementNode[] = parsedField.parsed.program.statements;
        if (statements.length !== 1 || !(statements[0] instanceof VariableDeclaration)) {
          throw new FragmentSyntaxDiagnostic(
            'Expected name: Type = expression field'
            + excerpt(fieldFile, fields, sourceRange(fieldFile, fieldStart, fieldEnd)));
        }
        const declaration: VariableDeclaration = statements[0] as VariableDeclaration;
        const annotation: TypeNode | null = declaration.typeAnnotation;
        const initializer: ExpressionNode | null = declaration.initializer;
        if (annotation === null || initializer === null) {
          throw new FragmentSyntaxDiagnostic(
            'Expected name: Type = expression field'
            + excerpt(fieldFile, fields, sourceRange(fieldFile, fieldStart, fieldEnd)));
        }
        state.push(new FieldFact(declaration.name, spellType(annotation),
          parsedField.initializerSource(initializer)));
      }
    }
    if (depth !== 0 || !isBlank(fields.substring(start, fields.length))) {
      throw new FragmentSyntaxDiagnostic('Unterminated field declaration'
        + excerpt(fieldFile, fields, sourceRange(fieldFile, start, fields.length)));
    }
    return new DealRegionFacts(declared, imports, callable, state);
  }
}
