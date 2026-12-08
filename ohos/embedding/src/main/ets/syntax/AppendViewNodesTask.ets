import { UiDiagnostic } from '../deal-compiler/dealui/diagnostic';
import { FragmentRegions, FragmentRootError } from './FragmentRegions';

// Only strings cross the taskpool boundary; error class identity stays local
// to the worker. Unexpected exceptions reject the task as infrastructure failures.
@Concurrent
export function appendViewNodesTask(source: string, nodes: string): string[] {
  try {
    return ['OK', FragmentRegions.appendViewNodes(source, nodes)];
  } catch (error) {
    if (error instanceof UiDiagnostic || error instanceof FragmentRootError) {
      return ['FRAGMENT_SYNTAX', error.message.slice(0, 2048)];
    }
    throw error as Error;
  }
}
