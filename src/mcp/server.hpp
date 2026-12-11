#pragma once

#include <atomic>
#include <condition_variable>
#include <future>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <set>
#include <string>
#include <utility>
#include <vector>

#include "core/json.hpp"

namespace hyperagent::mcp {

using Value = core::json::Value;

class Server {
public:
    [[noreturn]] void run();

private:
    bool runs_inline(const Value& message) const;
    void run_guarded(const Value& message);
    void dispatch(const Value& message);
    void drain();
    void handle(const Value& message);
    void handle_tools_call(const Value& id, const Value& params);
    void handle_task_call(const Value& id, const std::string& tool_name, const Value& arguments, const Value& task);
    bool handle_task_method(const std::string& method, const Value& id, const Value& params);
    bool deliver_client_response(const Value& message);
    std::optional<Value> ask_client(const std::string& method, const Value& params);
    void send(const Value& message, bool final = false);
    void log_message(const std::string& level, const Value& data);
    void emit_event(const Value& event);
    void ensure_monitor();
    void ensure_workspace_watch();
    void announce_resource_changes(const std::vector<std::string>& uris);
    void monitor_loop();
    void announce_progress(const Value& token, const std::string& name, long long step);
    void cancel_listens();

    std::mutex flight_mutex_;
    std::condition_variable flight_done_;
    int in_flight_ = 0;
    std::mutex write_mutex_;
    bool closing_ = false;
    std::mutex state_mutex_;
    std::optional<std::string> log_level_;
    std::vector<Value> log_queue_;
    std::vector<std::pair<Value, Value>> listens_;
    std::vector<std::string> subscriptions_;
    std::set<std::string> known_outputs_;
    bool monitor_running_ = false;
    bool workspace_watch_running_ = false;
    std::atomic<bool> client_elicits_ = false;
    std::mutex client_requests_mutex_;
    long long next_client_request_ = 0;
    std::map<std::string, std::shared_ptr<std::promise<Value>>> client_requests_;
};

}
