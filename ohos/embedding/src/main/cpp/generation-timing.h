#pragma once
#include <algorithm>
#include <string>
#include <vector>

// One generation owns these measurements even when operations overlap with
// other generations. Work is service time; queueing is reported separately.
struct GenerationTiming {
  long long modelMs = 0;
  long long compileMs = 0;
  long long compileQueueMs = 0;
  std::vector<int> workers;

  void record(const std::string& phase, long long workMs, long long queueMs, int worker) {
    workMs = std::max(0LL, workMs);
    if (phase == "model") modelMs += workMs;
    if (phase == "compile") {
      compileMs += workMs;
      compileQueueMs += std::max(0LL, queueMs);
      if (worker > 0 && std::find(workers.begin(), workers.end(), worker) == workers.end()) workers.push_back(worker);
    }
  }

  std::string jsonFields() const {
    std::string ids = "[";
    for (size_t i = 0; i < workers.size(); ++i) {
      if (i) ids += ",";
      ids += std::to_string(workers[i]);
    }
    return ",\"modelMs\":" + std::to_string(modelMs) +
        ",\"compileMs\":" + std::to_string(compileMs) +
        ",\"compileQueueMs\":" + std::to_string(compileQueueMs) + ",\"workers\":" + ids + "]";
  }
};
