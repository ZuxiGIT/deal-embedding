// Private checked compile lane over the existing EmbeddingHost worker pool.
// This file is staged only by the explicit nonpublication candidate preparation;
// it is not exported from Index.ets and is never part of the production HAR.
// The pool's request correlation, scheduling, timeout and settled reply delivery
// are inherited unchanged. A checked result is compilation only: it is delivered
// back through the existing mechanism reply and is never stored, admitted,
// mounted, executed or turned into a CheckerReply.
import jsvmhost from 'libjsvmhost.so';
import { EmbeddingHost } from './EmbeddingHost';
import { buildCheckedWorkerInputs } from './CheckedWorkerInputs';

const CHECKED_COMPILE_MODULE: string = 'embedding/checked-compiler';
const CHECKED_COMPILE_FUNCTION: string = 'compile';

export class CheckedEmbeddingHost extends EmbeddingHost {
  protected handlePrivateOp(opJson: string): boolean {
    let op: Record<string, Object | null>;
    try {
      op = JSON.parse(opJson) as Record<string, Object | null>;
    } catch (_) {
      return false;
    }
    if (op === null || typeof op !== 'object' || Array.isArray(op)) return false;
    if (op['module'] !== CHECKED_COMPILE_MODULE || op['function'] !== CHECKED_COMPILE_FUNCTION) return false;
    const id = op['id'];
    const args = op['args'];
    if (typeof id !== 'number' || !Array.isArray(args) || args.length < 2) return true;
    const list = args as Object[];
    const deal = list[0];
    const dealui = list[1];
    if (typeof deal !== 'string' || typeof dealui !== 'string' || deal.length === 0 || dealui.length === 0) {
      this.reply(id, false, null, 'EMBEDDING_FAILED',
        'Checked compile requires a DEAL and Deal UI source pair');
      return true;
    }
    const knownGeneration = op['generationId'];
    const generationId = typeof knownGeneration === 'string' ? knownGeneration : '';
    try {
      // The exact packaged accessors are the only host inputs. The helper refuses
      // unsupported identities/imports instead of inferring a project.
      const inputsJson = buildCheckedWorkerInputs(jsvmhost.getCheckedInputs(),
        jsvmhost.getCompileAssets(), deal, dealui);
      this.enqueueCompile(id, deal, dealui, generationId, inputsJson, true);
    } catch (error) {
      this.reply(id, false, null, 'EMBEDDING_FAILED',
        error instanceof Error ? error.message : String(error));
    }
    return true;
  }
}
