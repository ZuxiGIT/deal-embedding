#include "generation-timing.h"
#include <cassert>
#include <string>

// One generation owns its service and queue measurements even when another
// generation's work overlaps; negative samples clamp to zero.
int main() {
  GenerationTiming a, b;
  a.record("model", 2000, 0, 0);
  b.record("model", 5000, 0, 0);
  a.record("compile", 300, 20, 1);
  b.record("compile", 700, 80, 2);
  a.record("compile", 100, 10, 3);
  a.record("compile", -1, -1, 1);
  assert(a.modelMs == 2000 && a.compileMs == 400 && a.compileQueueMs == 30);
  assert(b.modelMs == 5000 && b.compileMs == 700 && b.compileQueueMs == 80);
  assert(a.workers.size() == 2 && b.workers.size() == 1);
  assert(a.jsonFields() == ",\"modelMs\":2000,\"compileMs\":400,\"compileQueueMs\":30,\"workers\":[1,3]");
  assert(b.jsonFields() == ",\"modelMs\":5000,\"compileMs\":700,\"compileQueueMs\":80,\"workers\":[2]");
  // A worker id of zero is not a real worker and does not enter the list.
  GenerationTiming c;
  c.record("compile", 5, 6, 0);
  assert(c.workers.empty());
  assert(c.compileMs == 5 && c.compileQueueMs == 6);
  assert(c.jsonFields() == ",\"modelMs\":0,\"compileMs\":5,\"compileQueueMs\":6,\"workers\":[]");
  // Unknown phases contribute nowhere.
  GenerationTiming d;
  d.record("transport", 9, 9, 7);
  assert(d.modelMs == 0 && d.compileMs == 0 && d.compileQueueMs == 0 && d.workers.empty());
}
