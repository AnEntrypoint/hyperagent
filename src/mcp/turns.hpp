#pragma once

#include <functional>
#include <optional>
#include <string>

#include "core/json.hpp"
#include "orch/orch.hpp"

namespace hyperagent::mcp {

using Value = core::json::Value;

using TurnRender = std::function<std::string(const Value& outcome)>;

class TurnBook {
public:
    std::string start(const Value& job, orch::TurnOptions options, TurnRender render);
    std::string record_finished(const std::string& name, const Value& call_result);
    void set_ttl(const std::string& turn_id, std::optional<double> ttl_ms);
    Value collect(const std::string& turn_id, double wait_seconds);
    Value task(const std::string& turn_id);
    Value task_result(const std::string& turn_id);
    Value cancel(const std::string& turn_id);
    Value tasks();
};

TurnBook& turn_book();

Value tool_result(const std::string& text, bool is_error);

using CompletionHook = std::function<void(const Value& summary)>;
void set_completion_hook(CompletionHook hook);

using TaskStatusHook = std::function<void(const Value& task)>;
void set_task_status_hook(TaskStatusHook hook);

}
