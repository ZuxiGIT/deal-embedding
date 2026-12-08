#pragma once
#include <chrono>
#include <map>
#include <mutex>
#include <string>
#include <vector>

// Owns the native half of each generation ticket. The pump starts and retires
// owners; the ArkTS lane may claim a queued ticket and submit one completion.
// A completion remains subject to retirement until the pump drains it.
class GenerationLedger {
 public:
  using Clock = std::chrono::steady_clock;
  using Time = Clock::time_point;
  struct Reply { std::string owner; std::string ticket; std::string json; };
  struct Timing { long long totalMs; long long dispatchMs; };

  bool start(const std::string& owner, Time now, Clock::duration limit = std::chrono::seconds(120)) {
    std::lock_guard<std::mutex> lock(mutex_);
    return owners_.emplace(owner, Owner{now, now + limit}).second;
  }
  bool enqueue(const std::string& owner, const std::string& ticket) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto held = owners_.find(owner);
    if (held == owners_.end() || ticket.empty() || ticket[0] == '0' ||
        ticket.find_first_not_of("0123456789") != std::string::npos) return false;
    auto& last = held->second.lastTicket;
    if (ticket.size() < last.size() || (ticket.size() == last.size() && ticket <= last)) return false;
    held->second.operations.emplace(ticket, Operation{});
    last = ticket;
    return true;
  }
  bool claim(const std::string& owner, const std::string& ticket, Time now) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto op = findLive(owner, ticket, now);
    if (!op || op->phase != Phase::Queued) return false;
    op->phase = Phase::Dispatched;
    op->start = now;
    return true;
  }
  bool complete(const std::string& owner, const std::string& ticket, std::string json, Time now) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto op = findLive(owner, ticket, now);
    if (!op || op->phase != Phase::Dispatched) return false;
    op->phase = Phase::Completed;
    op->workMs = millis(op->start, now);
    op->reply = std::move(json);
    return true;
  }
  void drop(const std::string& owner, const std::string& ticket) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto held = owners_.find(owner);
    if (held != owners_.end()) held->second.operations.erase(ticket);
  }
  std::vector<Reply> drain(Time now) {
    std::lock_guard<std::mutex> lock(mutex_);
    std::vector<Reply> out;
    for (auto& owner : owners_) {
      if (now >= owner.second.deadline) continue;
      auto& ops = owner.second.operations;
      for (auto op = ops.begin(); op != ops.end();) {
        if (op->second.phase != Phase::Completed) { ++op; continue; }
        owner.second.dispatchMs += op->second.workMs;
        out.push_back({owner.first, op->first, std::move(op->second.reply)});
        op = ops.erase(op);
      }
    }
    return out;
  }
  std::vector<std::string> expired(Time now) {
    std::lock_guard<std::mutex> lock(mutex_);
    std::vector<std::string> out;
    for (const auto& owner : owners_) if (now >= owner.second.deadline) out.push_back(owner.first);
    return out;
  }
  void clear() {
    std::lock_guard<std::mutex> lock(mutex_);
    owners_.clear();
  }
  Timing retire(const std::string& owner, Time now) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto held = owners_.find(owner);
    if (held == owners_.end()) return {0, 0};
    const Timing result{millis(held->second.start, now), held->second.dispatchMs};
    owners_.erase(held);
    return result;
  }

 private:
  enum class Phase { Queued, Dispatched, Completed };
  struct Operation { Phase phase = Phase::Queued; Time start{}; long long workMs = 0; std::string reply; };
  struct Owner { Time start; Time deadline; long long dispatchMs = 0; std::map<std::string, Operation> operations{}; std::string lastTicket{}; };
  static long long millis(Time start, Time end) {
    return end < start ? 0 : std::chrono::duration_cast<std::chrono::milliseconds>(end - start).count();
  }
  Operation* findLive(const std::string& owner, const std::string& ticket, Time now) {
    auto held = owners_.find(owner);
    if (held == owners_.end() || now >= held->second.deadline) return nullptr;
    auto op = held->second.operations.find(ticket);
    return op == held->second.operations.end() ? nullptr : &op->second;
  }
  std::mutex mutex_;
  std::map<std::string, Owner> owners_;
};
