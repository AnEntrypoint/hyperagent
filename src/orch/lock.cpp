#include "orch/lock.hpp"

#include <chrono>
#include <filesystem>
#include <thread>

#include "core/clock.hpp"
#include "core/files.hpp"
#include "orch/config.hpp"
#include "orch/orch.hpp"

namespace hyperagent::orch {

namespace {

using Value = core::json::Value;

std::filesystem::path lock_file(const std::string& name)
{
    return config::locks_dir() / (name + ".lock");
}

std::filesystem::path holder_file(const std::string& name)
{
    return config::locks_dir() / (name + ".holder");
}

Value own_holder_record()
{
    Value record = Value::object();
    record["pid"] = core::platform::current_process();
    record["pid_namespace"] = core::platform::process_namespace();
    record["command"] = core::platform::current_command();
    record["since"] = core::clock::now_epoch();
    return record;
}

Value read_holder_record(const std::string& name)
{
    const auto bytes = core::files::read_bytes(holder_file(name));
    const auto parsed = bytes ? core::json::parse(*bytes) : std::nullopt;
    Value record = parsed && parsed->is_object() ? *parsed : Value::object();
    const std::string own_namespace = core::platform::process_namespace();
    const Value* namespace_field = core::json::member(&record, "pid_namespace");
    const bool recorded = namespace_field != nullptr && namespace_field->is_string();
    const bool same_namespace = recorded && namespace_field->get<std::string>() == own_namespace;
    record["recorded"] = recorded;
    record["same_pid_namespace"] = same_namespace;
    return record;
}

}

SessionLock::SessionLock(const std::string& name, double wait_seconds, const std::atomic<bool>* cancelled,
                         const LockWaitNotice& on_wait)
{
    const auto directory = config::locks_dir();
    std::filesystem::create_directories(directory);
    descriptor_ = core::platform::lock_open(lock_file(name));
    if (descriptor_ == core::platform::no_lock) {
        throw Error("cannot open lock for agent " + config::python_repr(name));
    }
    const auto deadline = std::chrono::steady_clock::now()
        + std::chrono::duration_cast<std::chrono::steady_clock::duration>(std::chrono::duration<double>(wait_seconds));
    bool noticed = false;
    while (!core::platform::lock_try(descriptor_)) {
        if (!noticed && on_wait) {
            noticed = true;
            on_wait(read_holder_record(name));
        }
        const bool gave_up = cancelled != nullptr && cancelled->load();
        if (gave_up || std::chrono::steady_clock::now() >= deadline) {
            core::platform::lock_release(descriptor_);
            descriptor_ = core::platform::no_lock;
            throw Error("agent " + config::python_repr(name) + " is already being prompted: "
                        + describe_lock_holder(name, read_holder_record(name)));
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(200));
    }
    holder_file_ = holder_file(name);
    core::files::write_bytes(holder_file_, core::json::dumps(own_holder_record()));
}

SessionLock::~SessionLock()
{
    if (descriptor_ != core::platform::no_lock) {
        std::error_code ignored;
        std::filesystem::remove(holder_file_, ignored);
        core::platform::lock_release(descriptor_);
    }
}

Value session_lock_holder(const std::string& name)
{
    const auto path = lock_file(name);
    if (!std::filesystem::exists(path)) {
        return Value();
    }
    const auto probe = core::platform::lock_open(path);
    if (probe == core::platform::no_lock) {
        return Value();
    }
    const bool free = core::platform::lock_try(probe);
    core::platform::lock_release(probe);
    return free ? Value() : read_holder_record(name);
}

std::string describe_lock_holder(const std::string& name, const Value& holder)
{
    const std::string where = lock_file(name).string();
    if (!core::json::truthy(core::json::member(&holder, "recorded"))) {
        return where + " is held by a process that left no holder record (an older hyperagent, possibly in another "
                       "sandbox); it is released when that process exits";
    }
    const std::string pid = core::json::py_str(core::json::member(&holder, "pid"));
    const std::string space = core::json::py_str(core::json::member(&holder, "pid_namespace"));
    const std::string command = core::json::py_str(core::json::member(&holder, "command"));
    const bool here = core::json::truthy(core::json::member(&holder, "same_pid_namespace"));
    return where + " is held by pid " + pid + (here ? " in this pid namespace" : " in pid namespace " + space
                                               + " (another sandbox, not visible here)")
        + (command.empty() ? std::string() : " running `" + command + "`");
}

}
