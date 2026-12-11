#include "mcp/prompts.hpp"

#include <filesystem>
#include <initializer_list>
#include <string_view>
#include <utility>

#include "core/files.hpp"
#include "core/paths.hpp"
#include "core/text.hpp"
#include "mcp/args.hpp"

namespace hyperagent::mcp::prompts {

namespace {

constexpr std::string_view front_matter_fence = "---";
constexpr std::string_view description_key = "description:";
constexpr char fallback_description[] = "Dispatch loop for the hyperagent session";

Value object_of(std::initializer_list<std::pair<std::string, Value>> entries)
{
    Value out = Value::object();
    for (const auto& [key, item] : entries) {
        out[key] = item;
    }
    return out;
}

std::filesystem::path orchestrate_file()
{
    return core::paths::repo_root() / ".claude" / "skills" / "orchestrate" / "SKILL.md";
}

std::string orchestrate_source()
{
    const auto bytes = core::files::read_bytes(orchestrate_file());
    if (!bytes) {
        throw ToolFailure("FileNotFoundError", "no orchestrate instructions at " + orchestrate_file().string());
    }
    return core::text::sanitize_utf8(*bytes);
}

std::string line_at(const std::string& text, std::size_t start, std::size_t& next)
{
    const std::size_t newline = text.find('\n', start);
    next = newline == std::string::npos ? text.size() : newline + 1;
    std::string line = text.substr(start, (newline == std::string::npos ? text.size() : newline) - start);
    if (!line.empty() && line.back() == '\r') {
        line.pop_back();
    }
    return line;
}

struct SplitSkill {
    std::string front_matter;
    std::string body;
};

SplitSkill split_front_matter(const std::string& text)
{
    std::size_t next = 0;
    if (line_at(text, 0, next) != front_matter_fence) {
        return {"", text};
    }
    for (std::size_t start = next; start < text.size(); start = next) {
        if (line_at(text, start, next) == front_matter_fence) {
            return {text.substr(0, start), text.substr(next)};
        }
    }
    return {"", text};
}

std::string unquoted(std::string_view text)
{
    const std::string_view stripped = core::text::strip(text);
    if (stripped.size() >= 2 && (stripped.front() == '"' || stripped.front() == '\'')
        && stripped.back() == stripped.front()) {
        return std::string(stripped.substr(1, stripped.size() - 2));
    }
    return std::string(stripped);
}

std::string front_matter_description(const std::string& front_matter)
{
    std::size_t next = 0;
    for (std::size_t start = 0; start < front_matter.size(); start = next) {
        const std::string line = line_at(front_matter, start, next);
        if (std::string_view(line).starts_with(description_key)) {
            return unquoted(std::string_view(line).substr(description_key.size()));
        }
    }
    return fallback_description;
}

std::string orchestrate_description()
{
    try {
        return front_matter_description(split_front_matter(orchestrate_source()).front_matter);
    } catch (const ToolFailure&) {
        return fallback_description;
    }
}

}

Value list()
{
    Value items = Value::array();
    items.push_back(object_of({{"name", orchestrate_name}, {"title", "Orchestrate peers"},
                               {"description", orchestrate_description()}, {"arguments", Value::array()}}));
    return items;
}

bool known(const std::string& name)
{
    return name == orchestrate_name;
}

Value get(const std::string& name)
{
    if (!known(name)) {
        throw ToolFailure("ValueError", "unknown prompt " + name);
    }
    const SplitSkill skill = split_front_matter(orchestrate_source());
    const Value message = object_of({{"role", "user"},
                                     {"content", object_of({{"type", "text"}, {"text", skill.body}})}});
    return object_of({{"description", front_matter_description(skill.front_matter)},
                      {"messages", Value::array({message})}});
}

}
