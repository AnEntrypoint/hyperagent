#include "mcp/decisions.hpp"

#include <algorithm>
#include <mutex>
#include <regex>
#include <string_view>
#include <vector>

#include "core/clock.hpp"
#include "core/files.hpp"
#include "core/text.hpp"
#include "mcp/args.hpp"
#include "mcp/workspace.hpp"

namespace hyperagent::mcp::decisions {

namespace {

constexpr std::size_t date_length = 10;
constexpr char ledger_file[] = "decisions.md";
constexpr char choice_field[] = "decision";

std::mutex elicitor_mutex;
Elicitor current_elicitor;
std::mutex ledger_mutex;

struct Question {
    std::string question;
    std::vector<std::string> options;
    std::string recommended;
    std::string blocks;
};

std::string join(const std::vector<std::string>& items, std::string_view separator)
{
    std::string out;
    for (const auto& item : items) {
        out += out.empty() ? "" : std::string(separator);
        out += item;
    }
    return out;
}

std::string single_line(std::string text)
{
    for (auto& character : text) {
        if (character == '\n' || character == '\r') {
            character = ' ';
        }
    }
    return std::string(core::text::strip(text));
}

Question question_of(const Value& args)
{
    Question asked;
    asked.question = single_line(text_arg(args, "question"));
    if (asked.question.empty()) {
        throw ToolFailure("ValueError", "question is required");
    }
    for (const auto& option : text_list(arg(args, "options"))) {
        asked.options.push_back(single_line(option));
    }
    asked.recommended = single_line(text_arg(args, "recommended"));
    asked.blocks = single_line(text_arg(args, "blocks"));
    return asked;
}

long long next_number(const std::string& ledger)
{
    static const std::regex numbered(R"(^- D(\d+) )", std::regex::multiline);
    long long highest = 0;
    for (std::sregex_iterator match(ledger.begin(), ledger.end(), numbered), end; match != end; ++match) {
        highest = std::max(highest, std::stoll((*match)[1].str()));
    }
    return highest + 1;
}

std::string append_to_ledger(const Question& asked)
{
    std::lock_guard<std::mutex> lock(ledger_mutex);
    const auto path = workspace::specs_dir() / ledger_file;
    const std::string ledger = core::files::read_bytes(path).value_or(std::string());
    const std::string line = "- D" + std::to_string(next_number(ledger)) + " "
        + core::clock::iso_stamp(core::clock::now_epoch()).substr(0, date_length) + " " + asked.question
        + " | options: " + join(asked.options, ", ") + " | recommended: " + asked.recommended
        + " | blocks: " + asked.blocks;
    core::files::ensure_parent_directory(path);
    const bool needs_newline = !ledger.empty() && ledger.back() != '\n';
    core::files::append_bytes(path, (needs_newline ? "\n" : "") + line + "\n");
    return line;
}

Value elicitation_params(const Question& asked)
{
    Value choice = Value::object();
    choice["type"] = "string";
    choice["title"] = "Decision";
    choice["description"] = "Blocks: " + asked.blocks;
    if (!asked.options.empty()) {
        Value options = Value::array();
        for (const auto& option : asked.options) {
            options.push_back(option);
        }
        choice["enum"] = options;
    }
    if (!asked.recommended.empty()) {
        choice["default"] = asked.recommended;
    }
    Value properties = Value::object();
    properties[choice_field] = choice;
    Value schema = Value::object();
    schema["type"] = "object";
    schema["properties"] = properties;
    schema["required"] = Value::array({choice_field});
    Value params = Value::object();
    params["mode"] = "form";
    params["message"] = asked.question + (asked.recommended.empty() ? "" : " Recommended: " + asked.recommended + ".")
        + (asked.blocks.empty() ? "" : " Blocks: " + asked.blocks + ".");
    params["requestedSchema"] = schema;
    return params;
}

}

void set_elicitor(Elicitor elicitor)
{
    std::lock_guard<std::mutex> lock(elicitor_mutex);
    current_elicitor = std::move(elicitor);
}

std::string ask_owner(const Value& args)
{
    const Question asked = question_of(args);
    Elicitor elicitor;
    {
        std::lock_guard<std::mutex> lock(elicitor_mutex);
        elicitor = current_elicitor;
    }
    Value out = Value::object();
    out["question"] = asked.question;
    const std::optional<Value> answer = elicitor ? elicitor(elicitation_params(asked)) : std::nullopt;
    if (answer) {
        const std::string action = text_of(core::json::member(&*answer, "action"));
        out["asked"] = "elicitation";
        out["action"] = action;
        const Value* content = core::json::member(&*answer, "content");
        const Value* decision = content != nullptr && content->is_object() ? core::json::member(content, choice_field)
                                                                           : nullptr;
        if (action == "accept" && decision != nullptr) {
            out["decision"] = *decision;
            return dumps_indented(out);
        }
    } else {
        out["asked"] = "ledger";
    }
    out["ledger_line"] = append_to_ledger(asked);
    return dumps_indented(out);
}

}
