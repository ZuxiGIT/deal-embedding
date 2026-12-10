// Candidate-only adapter for an isolated checked-compile consumer.
//
// The launchable test consumer lives outside the library and must not import
// the native `libjsvmhost.so` module directly. This thin adapter exposes the
// packaged checked-input accessors through the same maintained
// `buildCheckedWorkerInputs` implementation used by `CheckedEmbeddingHost`, so
// the consumer sends exactly the checked input document the private pool lane
// sends. It adds no admission, storage, execution or public production export.
import jsvmhost from 'libjsvmhost.so';
import { buildCheckedWorkerInputs } from './CheckedWorkerInputs';

export function buildPackagedCheckedWorkerInputs(deal: string, dealui: string): string {
  return buildCheckedWorkerInputs(jsvmhost.getCheckedInputs(), jsvmhost.getCompileAssets(), deal, dealui);
}
