#pragma once

#include <atomic>
#include <filesystem>
#include <functional>
#include <string>

#include "core/json.hpp"
#include "core/platform.hpp"

namespace hyperagent::orch {

using LockWaitNotice = std::function<void(const core::json::Value& holder)>;

class SessionLock {
public:
    SessionLock(const std::string& name, double wait_seconds, const std::atomic<bool>* cancelled = nullptr,
                const LockWaitNotice& on_wait = {});
    ~SessionLock();

    SessionLock(const SessionLock&) = delete;
    SessionLock& operator=(const SessionLock&) = delete;

private:
    core::platform::LockHandle descriptor_ = core::platform::no_lock;
    std::filesystem::path holder_file_;
};

core::json::Value session_lock_holder(const std::string& name);
std::string describe_lock_holder(const std::string& name, const core::json::Value& holder);

}
