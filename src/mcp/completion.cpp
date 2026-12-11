#include "mcp/completion.hpp"

#include <algorithm>
#include <cstddef>
#include <initializer_list>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "journal/records.hpp"
#include "mcp/args.hpp"
#include "mcp/workspace.hpp"

namespace hyperagent::mcp::completion {

namespace {

constexpr std::size_t max_values = 100;
constexpr char outputs_template[] = "hyperagent://outputs/{project}/{session}";
constexpr char outputs_view_template[] = "hyperagent://outputs/{project}/{session}/view";

const std::set<std::string> peer_arguments{"name", "names", "project", "peer"};
const std::set<std::string> session_arguments{"session_id", "session"};

Value object_of(std::initializer_list<std::pair<std::string, Value>> entries)
{
    Value out = Value::object();
    for (const auto& [key, item] : entries) {
        out[key] = item;
    }
    return out;
}

std::optional<std::string> context_argument(const Value& params, std::initializer_list<const char*> keys)
{
    const Value* context = core::json::member(&params, "context");
    const Value* arguments = context != nullptr && context->is_object() ? core::json::member(context, "arguments")
                                                                         : nullptr;
    if (arguments == nullptr || !arguments->is_object()) {
        return std::nullopt;
    }
    for (const char* key : keys) {
        if (const auto value = optional_text(core::json::member(arguments, key)); value && !value->empty()) {
            return value;
        }
    }
    return std::nullopt;
}

std::vector<std::string> journal_column(const char* column, const std::optional<std::string>& project)
{
    std::set<std::string> values;
    for (const auto& row : journal::scan(std::nullopt, std::nullopt, std::nullopt, std::nullopt, 500)) {
        if (project && text_of(core::json::member(&row, "project")) != *project) {
            continue;
        }
        const std::string value = text_of(core::json::member(&row, column));
        if (!value.empty()) {
            values.insert(value);
        }
    }
    return {values.begin(), values.end()};
}

std::vector<std::string> candidates(const Value& params, const std::string& reference, const std::string& argument)
{
    if (reference == outputs_template || reference == outputs_view_template) {
        if (argument == "project") {
            return journal_column("project", std::nullopt);
        }
        if (argument == "session") {
            return journal_column("session", context_argument(params, {"project"}));
        }
        return {};
    }
    if (reference == workspace::queue_template || argument == "queue") {
        return workspace::queue_names();
    }
    if (reference == workspace::spec_template || argument == "spec") {
        return workspace::spec_names();
    }
    if (session_arguments.count(argument) != 0) {
        return workspace::saved_session_ids(context_argument(params, {"project", "name", "peer"}));
    }
    if (peer_arguments.count(argument) != 0) {
        return workspace::peer_names();
    }
    return {};
}

std::string reference_key(const Value& params)
{
    const Value* ref = core::json::member(&params, "ref");
    if (ref == nullptr || !ref->is_object()) {
        throw ToolFailure("ValueError", "completion needs a ref");
    }
    const std::string type = text_of(core::json::member(ref, "type"));
    if (type == "ref/resource") {
        return text_of(core::json::member(ref, "uri"));
    }
    return text_of(core::json::member(ref, "name"));
}

}

Value complete(const Value& params)
{
    const std::string reference = reference_key(params);
    const Value* argument = core::json::member(&params, "argument");
    if (argument == nullptr || !argument->is_object()) {
        throw ToolFailure("ValueError", "completion needs an argument");
    }
    const std::string name = text_of(core::json::member(argument, "name"));
    const std::string typed = text_of(core::json::member(argument, "value"));
    std::vector<std::string> matches;
    for (const auto& candidate : candidates(params, reference, name)) {
        if (std::string_view(candidate).starts_with(typed)) {
            matches.push_back(candidate);
        }
    }
    const std::size_t total = matches.size();
    Value values = Value::array();
    for (std::size_t index = 0; index < std::min(total, max_values); ++index) {
        values.push_back(matches[index]);
    }
    return object_of({{"completion", object_of({{"values", values}, {"total", static_cast<long long>(total)},
                                                {"hasMore", total > max_values}})}});
}

}
