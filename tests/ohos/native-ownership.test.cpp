#include <cassert>
#include <vector>
using JSVM_Env = void*;
using JSVM_HandleScope = void*;
enum JSVM_Status { JSVM_OK, JSVM_FAILED };
std::vector<JSVM_HandleScope> scopes;
int roots = 0, next = 0;
bool failOpen = false;
JSVM_Status OH_JSVM_OpenHandleScope(JSVM_Env, JSVM_HandleScope* out) {
  if (failOpen) return JSVM_FAILED;
  *out = reinterpret_cast<void*>(++next); scopes.push_back(*out); ++roots; return JSVM_OK;
}
JSVM_Status OH_JSVM_CloseHandleScope(JSVM_Env, JSVM_HandleScope scope) {
  assert(scopes.back() == scope); scopes.pop_back(); --roots; return JSVM_OK;
}
using napi_threadsafe_function = void*;
enum napi_status { napi_ok, napi_closing, napi_queue_full, napi_generic_failure };
enum napi_threadsafe_function_call_mode { napi_tsfn_nonblocking };
enum napi_threadsafe_function_release_mode { napi_tsfn_release, napi_tsfn_abort };
int posts = 0, releases = 0;
napi_status nextStatus = napi_ok;
napi_status napi_call_threadsafe_function(napi_threadsafe_function handle, void*, napi_threadsafe_function_call_mode) {
  assert(handle); ++posts; return nextStatus;
}
napi_status napi_release_threadsafe_function(napi_threadsafe_function handle, napi_threadsafe_function_release_mode) {
  assert(handle); ++releases; return napi_ok;
}
#include "native-ownership.h"

bool pass(bool active, bool fail) {
  JsHandles outer(nullptr); if (!outer) return false;
  if (!active) return true;
  failOpen = fail;
  JsHandles inner(nullptr); failOpen = false;
  if (!inner) return false;
  assert(roots == 2); return true;
}
int main() {
  for (int i=0;i<10000;++i) {
    assert(pass(false,false)); assert(roots==0);
    assert(pass(true,false)); assert(roots==0);
    assert(!pass(true,true)); assert(roots==0);
  }
  failOpen=true; assert(!pass(false,false)); assert(roots==0); failOpen=false;
  TsfnProducer producer; producer.bind(reinterpret_cast<void*>(1));
  nextStatus=napi_queue_full; assert(producer.post(nullptr)==napi_queue_full); assert(producer.active());
  nextStatus=napi_ok; assert(producer.post(nullptr)==napi_ok); producer.release(napi_tsfn_release);
  assert(releases==1); assert(producer.post(nullptr)==napi_closing); assert(posts==2);
  producer.bind(reinterpret_cast<void*>(2)); nextStatus=napi_closing;
  assert(producer.post(nullptr)==napi_closing); producer.release(napi_tsfn_abort);
  assert(releases==1); assert(posts==3);
  producer.bind(reinterpret_cast<void*>(3)); producer.release(napi_tsfn_abort); producer.release(napi_tsfn_abort);
  assert(releases==2); assert(producer.post(nullptr)==napi_closing);
  producer.bind(reinterpret_cast<void*>(4)); producer.invalidate(); assert(producer.post(nullptr)==napi_closing);
  assert(posts==3 && releases==2);
}
