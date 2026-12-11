#include "mcp/workspace.hpp"

#include <algorithm>
#include <chrono>
#include <cstdlib>
#include <map>
#include <set>
#include <string_view>
#include <system_error>
#include <thread>

#if defined(__linux__)
#include <poll.h>
#include <sys/inotify.h>
#include <unistd.h>
#endif

#include "core/files.hpp"
#include "core/paths.hpp"
#include "core/process.hpp"
#include "core/text.hpp"
#include "mcp/args.hpp"
#include "orch/orch.hpp"

namespace hyperagent::mcp::workspace {

namespace {

constexpr std::string_view markdown_suffix = ".md";
constexpr char decisions_stem[] = "decisions";
constexpr int unwatched_poll_ms = 2000;
constexpr int watched_safety_poll_ms = 30000;
constexpr int settle_ms = 50;

Value object_of(std::initializer_list<std::pair<std::string, Value>> entries)
{
    Value out = Value::object();
    for (const auto& [key, item] : entries) {
        out[key] = item;
    }
    return out;
}

std::filesystem::path root()
{
    return core::paths::repo_root();
}

std::filesystem::path script_path(const char* name)
{
    return root() / "scripts" / name;
}

bool valid_name(const std::string& name)
{
    return !name.empty() && name.front() != '.' && name.find_first_of("/\\") == std::string::npos;
}

std::vector<std::string> markdown_stems(const std::filesystem::path& directory)
{
    std::vector<std::string> stems;
    std::error_code error;
    for (std::filesystem::directory_iterator entry(directory, error), end; !error && entry != end;
         entry.increment(error)) {
        const std::string file = entry->path().filename().string();
        if (!entry->is_regular_file(error) || !file.ends_with(markdown_suffix)) {
            continue;
        }
        const std::string stem = file.substr(0, file.size() - markdown_suffix.size());
        if (valid_name(stem)) {
            stems.push_back(stem);
        }
    }
    std::sort(stems.begin(), stems.end());
    return stems;
}

std::optional<std::filesystem::path> peers_file()
{
    std::vector<std::filesystem::path> candidates;
    if (const char* chosen = std::getenv("HYPERAGENT_PEERS"); chosen != nullptr && *chosen != '\0') {
        candidates.emplace_back(chosen);
    }
    candidates.push_back(script_path("peers.local.json"));
    candidates.push_back(script_path("peers.json"));
    for (const auto& candidate : candidates) {
        if (core::files::is_regular_file(candidate)) {
            return candidate;
        }
    }
    return std::nullopt;
}

std::vector<Value> peer_entries()
{
    const auto file = peers_file();
    const auto bytes = file ? core::files::read_bytes(*file) : std::nullopt;
    const auto parsed = bytes ? core::json::parse(*bytes) : std::nullopt;
    std::vector<Value> entries;
    if (parsed && parsed->is_array()) {
        for (const auto& entry : *parsed) {
            if (entry.is_object()) {
                entries.push_back(entry);
            }
        }
    }
    return entries;
}

std::string node_output(const std::vector<std::string>& script_arguments)
{
    std::vector<std::string> argv{"node"};
    argv.insert(argv.end(), script_arguments.begin(), script_arguments.end());
    const core::process::Result result = core::process::run_capture(argv);
    if (result.exit_code != 0) {
        throw ToolFailure("RuntimeError", script_arguments.front() + " exited " + std::to_string(result.exit_code)
                                              + ": " + std::string(core::text::strip(result.standard_error)));
    }
    return result.standard_output;
}

resources::Content markdown_file(const std::filesystem::path& path, const std::string& what)
{
    const auto bytes = core::files::read_bytes(path);
    if (!bytes) {
        throw ToolFailure("FileNotFoundError", "no " + what + " at " + path.string());
    }
    return {core::text::sanitize_utf8(*bytes), "text/markdown"};
}

std::string named_suffix(const std::string& uri, std::string_view prefix)
{
    return std::string_view(uri).starts_with(prefix) ? uri.substr(prefix.size()) : std::string();
}

struct GatePaths {
    std::filesystem::path tickets;
    std::filesystem::path history;
};

std::optional<GatePaths> gate_paths()
{
    try {
        const auto parsed = core::json::parse(node_output({script_path("gate-ticket.cjs").string(), "where"}));
        if (!parsed || !parsed->is_object()) {
            return std::nullopt;
        }
        return GatePaths{text_of(core::json::member(&*parsed, "tickets")),
                         text_of(core::json::member(&*parsed, "history"))};
    } catch (const std::exception&) {
        return std::nullopt;
    }
}

std::string file_stamp(const std::filesystem::path& path)
{
    const auto stat = core::files::stat(path);
    return stat ? std::to_string(stat->size) + "@" + std::to_string(stat->mtime_epoch) : std::string("absent");
}

std::string directory_stamp(const std::filesystem::path& directory)
{
    std::vector<std::string> rows;
    std::error_code error;
    for (std::filesystem::directory_iterator entry(directory, error), end; !error && entry != end;
         entry.increment(error)) {
        rows.push_back(entry->path().filename().string() + "=" + file_stamp(entry->path()));
    }
    std::sort(rows.begin(), rows.end());
    std::string joined;
    for (const auto& row : rows) {
        joined += row + ";";
    }
    return joined;
}

using Fingerprint = std::map<std::string, std::string>;

Fingerprint fingerprint(const std::optional<GatePaths>& gate)
{
    Fingerprint stamps;
    for (const auto& name : spec_names()) {
        const std::string stamp = file_stamp(specs_dir() / (name + ".md"));
        stamps[spec_prefix + name] = stamp;
        if (name == decisions_stem) {
            stamps[decisions_uri] = stamp;
        }
    }
    for (const auto& name : queue_names()) {
        stamps[queue_prefix + name] = file_stamp(queue_dir() / (name + ".md"));
    }
    if (gate) {
        stamps[gate_uri] = directory_stamp(gate->tickets) + "|" + file_stamp(gate->history);
    }
    return stamps;
}

std::vector<std::string> changed_uris(const Fingerprint& before, const Fingerprint& after)
{
    std::set<std::string> changed;
    for (const auto& [uri, stamp] : after) {
        const auto found = before.find(uri);
        if (found == before.end() || found->second != stamp) {
            changed.insert(uri);
        }
    }
    for (const auto& [uri, stamp] : before) {
        if (after.count(uri) == 0) {
            changed.insert(uri);
        }
    }
    const bool cycle_moved = std::any_of(changed.begin(), changed.end(), [](const std::string& uri) {
        return uri == gate_uri || std::string_view(uri).starts_with(queue_prefix);
    });
    if (cycle_moved) {
        changed.insert(cycle_uri);
    }
    return {changed.begin(), changed.end()};
}

std::vector<std::filesystem::path> watched_directories(const std::optional<GatePaths>& gate)
{
    std::vector<std::filesystem::path> directories{specs_dir(), queue_dir()};
    if (gate) {
        directories.push_back(gate->tickets);
        directories.push_back(gate->history.parent_path());
    }
    return directories;
}

class ChangeWake {
public:
    explicit ChangeWake(std::vector<std::filesystem::path> directories)
        : directories_(std::move(directories))
    {
#if defined(__linux__)
        descriptor_ = ::inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
#endif
    }

    ~ChangeWake()
    {
#if defined(__linux__)
        if (descriptor_ >= 0) {
            ::close(descriptor_);
        }
#endif
    }

    ChangeWake(const ChangeWake&) = delete;
    ChangeWake& operator=(const ChangeWake&) = delete;

    void wait()
    {
        const bool all_watched = watch_missing();
#if defined(__linux__)
        if (descriptor_ >= 0) {
            pollfd readable{descriptor_, POLLIN, 0};
            if (::poll(&readable, 1, all_watched ? watched_safety_poll_ms : unwatched_poll_ms) > 0) {
                std::this_thread::sleep_for(std::chrono::milliseconds(settle_ms));
                drain();
            }
            return;
        }
#endif
        std::this_thread::sleep_for(std::chrono::milliseconds(unwatched_poll_ms));
    }

private:
    bool watch_missing()
    {
#if defined(__linux__)
        if (descriptor_ < 0) {
            return false;
        }
        constexpr std::uint32_t mask = IN_CREATE | IN_DELETE | IN_MODIFY | IN_ATTRIB | IN_CLOSE_WRITE
            | IN_MOVED_FROM | IN_MOVED_TO | IN_DELETE_SELF | IN_MOVE_SELF;
        bool all_watched = true;
        for (const auto& directory : directories_) {
            if (watched_.count(directory.string()) != 0) {
                continue;
            }
            if (::inotify_add_watch(descriptor_, directory.c_str(), mask) >= 0) {
                watched_.insert(directory.string());
            } else {
                all_watched = false;
            }
        }
        return all_watched;
#else
        return false;
#endif
    }

#if defined(__linux__)
    void drain()
    {
        alignas(inotify_event) char buffer[4096];
        bool watch_lost = false;
        ssize_t received = 0;
        while ((received = ::read(descriptor_, buffer, sizeof buffer)) > 0) {
            for (ssize_t offset = 0; offset < received;) {
                const auto* event = reinterpret_cast<const inotify_event*>(buffer + offset);
                watch_lost = watch_lost || (event->mask & (IN_IGNORED | IN_DELETE_SELF | IN_MOVE_SELF)) != 0;
                offset += static_cast<ssize_t>(sizeof(inotify_event) + event->len);
            }
        }
        if (watch_lost) {
            ::close(descriptor_);
            descriptor_ = ::inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
            watched_.clear();
        }
    }

    int descriptor_ = -1;
#endif
    std::vector<std::filesystem::path> directories_;
    std::set<std::string> watched_;
};

}

std::filesystem::path specs_dir()
{
    return root() / "specs";
}

std::filesystem::path queue_dir()
{
    return specs_dir() / "queue";
}

std::vector<std::string> spec_names()
{
    return markdown_stems(specs_dir());
}

std::vector<std::string> queue_names()
{
    return markdown_stems(queue_dir());
}

std::vector<std::string> peer_names()
{
    std::set<std::string> saved;
    for (const auto& entry : peer_entries()) {
        const std::string name = text_of(core::json::member(&entry, "name"));
        if (!name.empty()) {
            saved.insert(name);
        }
    }
    std::set<std::string> unsaved_projects;
    try {
        for (const auto& project : orch::list_projects()) {
            const std::string name = text_of(core::json::member(&project, "name"));
            if (!name.empty() && saved.count(name) == 0) {
                unsaved_projects.insert(name);
            }
        }
    } catch (const std::exception&) {
    }
    std::vector<std::string> saved_first(saved.begin(), saved.end());
    saved_first.insert(saved_first.end(), unsaved_projects.begin(), unsaved_projects.end());
    return saved_first;
}

std::vector<std::string> saved_session_ids(const std::optional<std::string>& peer)
{
    std::vector<std::string> sessions;
    for (const auto& entry : peer_entries()) {
        const std::string session = text_of(core::json::member(&entry, "session"));
        const bool wanted = !peer || peer->empty() || text_of(core::json::member(&entry, "name")) == *peer;
        if (wanted && !session.empty()) {
            sessions.push_back(session);
        }
    }
    return sessions;
}

Value resource_list()
{
    Value items = Value::array();
    items.push_back(object_of({{"uri", cycle_uri}, {"name", "cycle"},
                               {"description", "One line per peer: liveness, last turn, git state, queue and gate"},
                               {"mimeType", "text/plain"}}));
    items.push_back(object_of({{"uri", decisions_uri}, {"name", "decisions"},
                               {"description", "The owner decisions ledger"}, {"mimeType", "text/markdown"}}));
    items.push_back(object_of({{"uri", gate_uri}, {"name", "gate"},
                               {"description", "Gate tickets in turn order, then per-owner window history"},
                               {"mimeType", "text/plain"}}));
    for (const auto& name : queue_names()) {
        items.push_back(object_of({{"uri", queue_prefix + name}, {"name", "queue " + name},
                                   {"description", "Work queue for " + name}, {"mimeType", "text/markdown"}}));
    }
    for (const auto& name : spec_names()) {
        items.push_back(object_of({{"uri", spec_prefix + name}, {"name", "spec " + name},
                                   {"description", "Spec " + name}, {"mimeType", "text/markdown"}}));
    }
    return items;
}

Value resource_templates()
{
    Value items = Value::array();
    items.push_back(object_of({{"uriTemplate", queue_template}, {"name", "queue"},
                               {"description", "Work queue for one peer"}, {"mimeType", "text/markdown"}}));
    items.push_back(object_of({{"uriTemplate", spec_template}, {"name", "spec"},
                               {"description", "One spec by name"}, {"mimeType", "text/markdown"}}));
    return items;
}

bool owns_uri(const std::string& uri)
{
    return uri == cycle_uri || uri == decisions_uri || uri == gate_uri
        || valid_name(named_suffix(uri, queue_prefix)) || valid_name(named_suffix(uri, spec_prefix));
}

resources::Content read(const std::string& uri)
{
    if (uri == cycle_uri) {
        return {node_output({script_path("cycle.cjs").string()}), "text/plain"};
    }
    if (uri == gate_uri) {
        const std::string gate = script_path("gate-ticket.cjs").string();
        return {"# tickets\n" + node_output({gate, "list"}) + "# history\n" + node_output({gate, "history"}),
                "text/plain"};
    }
    if (uri == decisions_uri) {
        return markdown_file(specs_dir() / "decisions.md", "decisions ledger");
    }
    if (const std::string peer = named_suffix(uri, queue_prefix); valid_name(peer)) {
        return markdown_file(queue_dir() / (peer + ".md"), "queue " + peer);
    }
    if (const std::string name = named_suffix(uri, spec_prefix); valid_name(name)) {
        return markdown_file(specs_dir() / (name + ".md"), "spec " + name);
    }
    throw ToolFailure("ValueError", "unknown resource " + uri);
}

[[noreturn]] void watch_changes(const ChangeHandler& on_change)
{
    const std::optional<GatePaths> gate = gate_paths();
    ChangeWake wake(watched_directories(gate));
    Fingerprint previous = fingerprint(gate);
    while (true) {
        wake.wait();
        Fingerprint current = fingerprint(gate);
        const std::vector<std::string> changed = changed_uris(previous, current);
        previous = std::move(current);
        if (!changed.empty()) {
            on_change(changed);
        }
    }
}

}
