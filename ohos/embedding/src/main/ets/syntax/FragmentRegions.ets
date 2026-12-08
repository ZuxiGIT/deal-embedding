import { UiParser } from '../deal-compiler/dealui/parser';
import { Call } from '../deal-compiler/dealui/model';

/** A valid parse that does not supply the root shape required by the edit. */
export class FragmentRootError extends Error {}

/** Compiler-parsed source editing mechanisms; no generation or recovery policy. */
export class FragmentRegions {
  private constructor() {}

  /** Insert nodes in the parsed root view, preserving every original UTF-16 source unit. */
  public static appendViewNodes(source: string, nodes: string): string {
    const module = UiParser.parseViews('experience.dealui', source);
    const roots = module.views.filter(view => view.root);
    if (roots.length !== 1) {
      throw new FragmentRootError('Expected one root view');
    }
    const root = roots[0];
    if (root.nodes.length !== 1 || !(root.nodes[0] instanceof Call)) {
      throw new FragmentRootError('Expected one root view call');
    }
    const call = root.nodes[0] as Call;
    const block = call.childBlock;
    if (block === null) {
      const pack = module.imports.find(item => item.specifier === './platform.dealui-pack');
      if (pack === undefined) {
        throw new FragmentRootError('Missing UI pack import');
      }
      const start = FragmentRegions.offset(source, call.span.line, call.span.column);
      const end = FragmentRegions.offset(source, call.span.endLine, call.span.endColumn) + 1;
      const result = source.substring(0, start) + pack.alias + '.Column() {\n'
        + source.substring(start, end) + '\n' + nodes + '}\n' + source.substring(end);
      UiParser.parseViews('experience.dealui', result);
      return result;
    }
    const offset = FragmentRegions.offset(source, block.endLine, block.endColumn);
    if (offset >= source.length || source.charAt(offset) !== '}') {
      throw new Error('Invalid root view terminator');
    }
    const result = source.substring(0, offset) + '\n' + nodes + source.substring(offset);
    UiParser.parseViews('experience.dealui', result);
    return result;
  }

  private static offset(source: string, line: number, column: number): number {
    let offset = 0;
    for (let current = 1; current < line; current++) {
      const next = source.indexOf('\n', offset);
      if (next < 0) {
        throw new Error('Invalid view range');
      }
      offset = next + 1;
    }
    return offset + column - 1;
  }
}
