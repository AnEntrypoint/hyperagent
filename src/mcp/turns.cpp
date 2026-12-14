#include "mcp/turns.hpp"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <random>
#include <thread>

#include "core/clock.hpp"
#include "mcp/args.hpp"
#include "orch/config.hpp"
#include "orch/lock.hpp"
#include "orch/turn.hpp"

namespace hyperagent::mcp {

namespace {

constexpr double retention_seconds = 6 * 3600.0;
constexpr double minimum_wait_seconds = 0.1;
constexpr double milliseconds_per_second = 1000.0;
constexpr long long task_poll_interval_ms = 5000;
constexpr char related_task_key[] = "io.modelcontextprotocol/related-task";
constexpr char status_working[] = "working";
constexpr char status_completed[] = "completed";
constexpr char status_failed[] = "failed";
constexpr char status_cancelled[] = "cancelled";

struct Record {
    std::string name;
    double started = 0.0;
    double updated = 0.0;
    std::optional<double> ttl_ms;
    std::shared_ptr<std::atomic<bool>> cancelled = std::make_shared<std::atomic<bool>>(false);
    std::shared_ptr<std::atomic<bool>> lock_held = std::make_shared<std::atomic<bool>>(false);
    std::mutex mutex;
    std::condition_variable changed;
    std::string status = status_working;
    std::optional<Value> result;
    std::optional<Value> call_result;
};

std::mutex book_mutex;
std::map<std::string, std::shared_ptr<Record>> records;

std::mutex hook_mutex;
CompletionHook completion_hook;
TaskStatusHook task_status_hook;

std::string make_turn_id()
{
    thread_local std::mt19937_64 engine{std::random_device{}()};
    constexpr char digits[] = "0123456789abcdef";
    std::string id;
    for (int index = 0; index < 12; ++index) {
        id.push_back(digits[engine() & 0xF]);
    }
    return id;
}

bool terminal(const Record& record)
{
    return record.status != status_working;
}

double expiry_of(const Record& record)
{
    return record.ttl_ms ? record.started + *record.ttl_ms / milliseconds_per_second
                         : record.started + retention_seconds;
}

void prune_locked()
{
    const double now = core::clock::now_epoch();
    for (auto iterator = records.begin(); iterator != records.end();) {
        std::lock_guard<std::mutex> lock(iterator->second->mutex);
        const bool finished = iterator->second->result.has_value() && terminal(*iterator->second);
        if (finished && expiry_of(*iterator->second) < now) {
            iterator = records.erase(iterator);
        } else {
            ++iterator;
        }
    }
}

std::shared_ptr<Record> find_record(const std::string& turn_id)
{
    std::lock_guard<std::mutex> lock(book_mutex);
    const auto found = records.find(turn_id);
    if (found == records.end()) {
        throw ToolFailure("ValueError", "unknown turn " + orch::config::python_repr(turn_id));
    }
    return found->second;
}

std::shared_ptr<Record> add_record(const std::string& turn_id, const std::string& name)
{
    auto record = std::make_shared<Record>();
    record->name = name;
    record->started = core::clock::now_epoch();
    record->updated = record->started;
    std::lock_guard<std::mutex> lock(book_mutex);
    prune_locked();
    records[turn_id] = record;
    return record;
}

Value task_locked(const std::string& turn_id, const Record& record)
{
    Value task = Value::object();
    task["taskId"] = turn_id;
    task["status"] = record.status;
    task["statusMessage"] = record.name + " " + record.status;
    task["createdAt"] = core::clock::iso_stamp(record.started);
    task["lastUpdatedAt"] = core::clock::iso_stamp(record.updated);
    task["ttl"] = record.ttl_ms ? Value(static_cast<long long>(*record.ttl_ms)) : Value();
    task["pollInterval"] = task_poll_interval_ms;
    return task;
}

Value failure_result(const Value& job, const std::exception& failure, double started)
{
    Value result = Value::object();
    result["name"] = core::json::str_or_empty(core::json::member(&job, "name"));
    const Value* harness = core::json::member(&job, "harness");
    result["harness"] = harness != nullptr ? *harness : Value();
    const Value* cwd = core::json::member(&job, "cwd");
    result["cwd"] = cwd != nullptr ? *cwd : Value();
    result["status"] = "error";
    result["text"] = failure_text(failure);
    result["acked"] = false;
    result["pane_tail"] = Value::array();
    result["duration_s"] = core::clock::round_to(core::clock::now_epoch() - started, 1);
    return result;
}

Value member_or(const Value& outcome, const char* key, Value fallback)
{
    const Value* found = core::json::member(&outcome, key);
    return found != nullptr ? *found : std::move(fallback);
}

void announce_completion(const std::string& turn_id, const std::shared_ptr<Record>& record)
{
    Value summary = Value::object();
    {
        std::lock_guard<std::mutex> lock(record->mutex);
        summary["turn_id"] = turn_id;
        summary["name"] = record->name;
        const Value& outcome = *record->result;
        summary["status"] = member_or(outcome, "status", Value());
        summary["acked"] = member_or(outcome, "acked", Value(false));
        summary["duration_s"] = member_or(outcome, "duration_s", Value());
        summary["output_session"] = member_or(outcome, "output_session", Value());
    }
    CompletionHook hook;
    {
        std::lock_guard<std::mutex> lock(hook_mutex);
        hook = completion_hook;
    }
    if (hook) {
        hook(summary);
    }
}

void announce_status(const Value& task)
{
    TaskStatusHook hook;
    {
        std::lock_guard<std::mutex> lock(hook_mutex);
        hook = task_status_hook;
    }
    if (hook) {
        hook(task);
    }
}

}

Value tool_result(const std::string& text, bool is_error)
{
    Value content = Value::object();
    content["type"] = "text";
    content["text"] = text;
    Value out = Value::object();
    out["content"] = Value::array({content});
    out["isError"] = is_error;
    return out;
}

void set_completion_hook(CompletionHook hook)
{
    std::lock_guard<std::mutex> lock(hook_mutex);
    completion_hook = std::move(hook);
}

void set_task_status_hook(TaskStatusHook hook)
{
    std::lock_guard<std::mutex> lock(hook_mutex);
    task_status_hook = std::move(hook);
}

std::string TurnBook::start(const Value& job, orch::TurnOptions options, TurnRender render)
{
    const std::string turn_id = make_turn_id();
    const auto record = add_record(turn_id, core::json::str_or_empty(core::json::member(&job, "name")));
    options.cancelled = record->cancelled;
    options.lock_held = record->lock_held;
    std::thread([turn_id, record, job, options, render]() {
        Value outcome;
        std::optional<Value> call_result;
        try {
            outcome = orch::turn::run_job(job, options);
            call_result = tool_result(render(outcome), false);
        } catch (const std::exception& failure) {
            outcome = failure_result(job, failure, record->started);
            call_result = tool_result(failure_text(failure), true);
        }
        Value task;
        bool status_changed = false;
        {
            std::lock_guard<std::mutex> lock(record->mutex);
            record->result = std::move(outcome);
            if (!terminal(*record)) {
                const Value* is_error = core::json::member(&*call_result, "isError");
                record->status = core::json::truthy(is_error) ? status_failed : status_completed;
                record->call_result = std::move(call_result);
                record->updated = core::clock::now_epoch();
                status_changed = true;
            }
            task = task_locked(turn_id, *record);
            record->changed.notify_all();
        }
        announce_completion(turn_id, record);
        if (status_changed) {
            announce_status(task);
        }
    }).detach();
    return turn_id;
}

std::string TurnBook::record_finished(const std::string& name, const Value& call_result)
{
    const std::string turn_id = make_turn_id();
    const auto record = add_record(turn_id, name);
    Value task;
    {
        std::lock_guard<std::mutex> lock(record->mutex);
        record->result = call_result;
        record->call_result = call_result;
        record->status = core::json::truthy(core::json::member(&call_result, "isError")) ? status_failed
                                                                                          : status_completed;
        task = task_locked(turn_id, *record);
    }
    announce_status(task);
    return turn_id;
}

void TurnBook::set_ttl(const std::string& turn_id, std::optional<double> ttl_ms)
{
    const auto record = find_record(turn_id);
    std::lock_guard<std::mutex> lock(record->mutex);
    record->ttl_ms = ttl_ms;
}

Value TurnBook::collect(const std::string& turn_id, double wait_seconds)
{
    const auto record = find_record(turn_id);
    std::unique_lock<std::mutex> lock(record->mutex);
    if (!record->result.has_value()) {
        const double bounded = std::max(minimum_wait_seconds, wait_seconds);
        record->changed.wait_for(lock, std::chrono::duration<double>(bounded),
                                 [&record]() { return record->result.has_value(); });
    }
    Value out = Value::object();
    out["turn_id"] = turn_id;
    out["name"] = record->name;
    if (!record->result.has_value()) {
        out["state"] = record->status == status_cancelled ? status_cancelled : "running";
        out["elapsed_s"] = core::clock::round_to(core::clock::now_epoch() - record->started, 1);
        if (!record->lock_held->load()) {
            const Value holder = orch::session_lock_holder(record->name);
            if (!holder.is_null()) {
                out["waiting_for_lock"] = orch::describe_lock_holder(record->name, holder);
                out["lock_holder"] = holder;
            }
        }
        return out;
    }
    out["state"] = "done";
    out["result"] = *record->result;
    return out;
}

Value TurnBook::task(const std::string& turn_id)
{
    const auto record = find_record(turn_id);
    std::lock_guard<std::mutex> lock(record->mutex);
    return task_locked(turn_id, *record);
}

Value TurnBook::task_result(const std::string& turn_id)
{
    const auto record = find_record(turn_id);
    std::unique_lock<std::mutex> lock(record->mutex);
    record->changed.wait(lock, [&record]() { return terminal(*record); });
    Value out = *record->call_result;
    Value related = Value::object();
    related["taskId"] = turn_id;
    Value meta = Value::object();
    meta[related_task_key] = related;
    out["_meta"] = meta;
    return out;
}

Value TurnBook::cancel(const std::string& turn_id)
{
    const auto record = find_record(turn_id);
    Value task;
    {
        std::lock_guard<std::mutex> lock(record->mutex);
        if (terminal(*record)) {
            throw ToolFailure("ValueError", "Cannot cancel task: already in terminal status '" + record->status + "'");
        }
        record->cancelled->store(true);
        record->status = status_cancelled;
        record->updated = core::clock::now_epoch();
        record->call_result = tool_result("turn " + turn_id + " for " + record->name + " was cancelled", true);
        task = task_locked(turn_id, *record);
        record->changed.notify_all();
    }
    announce_status(task);
    return task;
}

Value TurnBook::tasks()
{
    std::vector<std::pair<std::string, std::shared_ptr<Record>>> listed;
    {
        std::lock_guard<std::mutex> lock(book_mutex);
        prune_locked();
        listed.assign(records.begin(), records.end());
    }
    std::sort(listed.begin(), listed.end(), [](const auto& left, const auto& right) {
        return left.second->started < right.second->started;
    });
    Value items = Value::array();
    for (const auto& [turn_id, record] : listed) {
        std::lock_guard<std::mutex> lock(record->mutex);
        items.push_back(task_locked(turn_id, *record));
    }
    Value out = Value::object();
    out["tasks"] = items;
    return out;
}

TurnBook& turn_book()
{
    static TurnBook book;
    return book;
}

}
