#include "generation-ledger.h"
#include <cassert>
#include <chrono>

int main() {
  using namespace std::chrono;
  GenerationLedger ledger;
  const GenerationLedger::Time t{};
  assert(ledger.start("a", t));
  assert(ledger.start("b", t + milliseconds(5)));
  assert(!ledger.start("a", t));
  assert(ledger.enqueue("a", "1"));
  assert(ledger.enqueue("b", "1"));
  assert(!ledger.enqueue("a", "1"));
  assert(!ledger.complete("a", "1", "early", t));
  assert(ledger.claim("a", "1", t + milliseconds(10)));
  assert(ledger.claim("b", "1", t + milliseconds(15)));
  assert(!ledger.claim("b", "1", t));
  assert(ledger.complete("b", "1", "B", t + milliseconds(20)));
  assert(!ledger.complete("b", "1", "duplicate", t));
  auto replies = ledger.drain(t + milliseconds(50));
  assert(replies.size() == 1 && replies[0].owner == "b" && replies[0].json == "B");
  assert(!ledger.enqueue("b", "1"));
  assert(!ledger.complete("b", "1", "late", t));
  const auto b = ledger.retire("b", t + milliseconds(30));
  assert(b.totalMs == 25 && b.dispatchMs == 5);
  assert(ledger.complete("a", "1", "A", t + milliseconds(40)));
  replies = ledger.drain(t + milliseconds(50));
  assert(replies.size() == 1 && replies[0].owner == "a");
  const auto a = ledger.retire("a", t + milliseconds(50));
  assert(a.totalMs == 50 && a.dispatchMs == 30);
  // Cancellation before a queued operation claims its native ticket.
  assert(ledger.start("c", t)); assert(ledger.enqueue("c", "1"));
  ledger.retire("c", t);
  assert(!ledger.claim("c", "1", t)); assert(!ledger.enqueue("c", "2"));
  // Cancellation while dispatched, and after completion but before drain.
  for (const std::string owner : {"d", "e"}) {
    assert(ledger.start(owner, t)); assert(ledger.enqueue(owner, "1"));
    assert(ledger.claim(owner, "1", t));
    if (owner == "e") assert(ledger.complete(owner, "1", "queued", t));
    ledger.retire(owner, t);
    assert(!ledger.complete(owner, "1", "late", t)); assert(ledger.drain(t + milliseconds(50)).empty());
  }
  assert(ledger.start("f", t, milliseconds(120))); assert(ledger.enqueue("f", "1"));
  assert(ledger.expired(t + milliseconds(119)).empty());
  assert(ledger.expired(t + milliseconds(120)) == std::vector<std::string>{"f"});
  assert(!ledger.claim("f", "1", t + milliseconds(120)));
  ledger.drop("f", "1"); assert(!ledger.claim("f", "1", t));
  ledger.retire("f", t); assert(ledger.expired(t + seconds(1)).empty());
}
