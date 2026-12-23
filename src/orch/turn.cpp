#include "orch/turn.hpp"

#include <algorithm>
#include <array>
#include <cctype>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <ctime>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

#include "core/clock.hpp"
#include "core/files.hpp"
#include "core/json.hpp"
#include "core/platform.hpp"
#include "core/text.hpp"
#include "journal/journal.hpp"
#include "orch/ccbridge.hpp"
#include "orch/remote.hpp"
#include "orch/config.hpp"
#include "orch/harness.hpp"
#include "orch/lock.hpp"
#include "orch/projects.hpp"
#include "orch/state.hpp"
#include "orch/trust.hpp"
#include "orch/websocket.hpp"

namespace hyperagent::orch::turn {

namespace {

using Clock = std::chrono::steady_clock;

double epoch_now()
{
    return core::clock::now_epoch();
}

std::string text_of(const Value* value)
{
    return core::json::str_or_empty(value);
}

bool has_marker(const std::string& haystack, std::string_view needle)
{
    return haystack.find(needle) != std::string::npos;
}

std::optional<std::string> optional_text(const std::string& value)
{
    if (value.empty()) {
        return std::nullopt;
    }
    return value;
}

std::string url_encode(std::string_view text)
{
    static constexpr char hex[] = "0123456789ABCDEF";
    std::string out;
    for (const unsigned char symbol : text) {
        if (std::isalnum(symbol) || symbol == '_' || symbol == '.' || symbol == '-' || symbol == '~') {
            out.push_back(static_cast<char>(symbol));
        } else if (symbol == ' ') {
            out.push_back('+');
        } else {
            out.push_back('%');
            out.push_back(hex[symbol >> 4U]);
            out.push_back(hex[symbol & 0x0FU]);
        }
    }
    return out;
}

std::string session_from_launch_args(const Value& args, bool& found)
{
    found = false;
    if (!args.is_array()) {
        return "";
    }
    static const std::vector<std::string> selectors{"--resume", "-r", "--session", "resume", "--continue"};
    for (std::size_t index = 0; index < args.size(); ++index) {
        const std::string value = core::json::py_str(&args[index]);
        bool selector = false;
        for (const auto& known : selectors) {
            selector = selector || value == known;
        }
        if (!selector) {
            continue;
        }
        const std::string following = index + 1 < args.size() ? core::json::py_str(&args[index + 1]) : std::string();
        if (!following.empty() && !following.starts_with('-')) {
            found = true;
            return following;
        }
    }
    return "";
}

bool resumes_saved_session(const Value& args)
{
    if (!args.is_array()) {
        return false;
    }
    for (const auto& item : args) {
        const std::string value = core::json::py_str(&item);
        if (value == "--resume" || value == "-r" || value == "--continue" || value == "--fork-session") {
            return true;
        }
    }
    return false;
}

bool days_valid(int year, int month, int day)
{
    static constexpr int days[] = {31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31};
    if (month < 1 || month > 12 || day < 1) {
        return false;
    }
    const bool leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    const int limit = month == 2 && leap ? 29 : days[month - 1];
    return day <= limit;
}

std::optional<double> parse_stamp(const std::string& raw)
{
    std::string text = raw;
    if (!text.empty() && text.back() == 'Z') {
        text.pop_back();
        text += "+00:00";
    }
    int year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0;
    int consumed = 0;
    if (std::sscanf(text.c_str(), "%4d-%2d-%2d%n", &year, &month, &day, &consumed) != 3 || consumed != 10) {
        return std::nullopt;
    }
    std::size_t cursor = 10;
    bool has_time = false;
    if (cursor < text.size() && (text[cursor] == 'T' || text[cursor] == ' ')) {
        ++cursor;
        if (std::sscanf(text.c_str() + cursor, "%2d:%2d%n", &hour, &minute, &consumed) != 2 || consumed != 5) {
            return std::nullopt;
        }
        cursor += 5;
        has_time = true;
        if (cursor < text.size() && text[cursor] == ':') {
            if (std::sscanf(text.c_str() + cursor + 1, "%2d%n", &second, &consumed) != 1 || consumed != 2) {
                return std::nullopt;
            }
            cursor += 3;
        }
    }
    double fraction = 0.0;
    if (has_time && cursor < text.size() && text[cursor] == '.') {
        std::size_t end = cursor + 1;
        while (end < text.size() && std::isdigit(static_cast<unsigned char>(text[end]))) {
            ++end;
        }
        if (end == cursor + 1) {
            return std::nullopt;
        }
        fraction = std::stod("0." + text.substr(cursor + 1, end - cursor - 1));
        cursor = end;
    }
    std::optional<long> offset_seconds;
    if (has_time && cursor < text.size() && (text[cursor] == '+' || text[cursor] == '-')) {
        const int sign = text[cursor] == '-' ? -1 : 1;
        int offset_hours = 0, offset_minutes = 0;
        if (std::sscanf(text.c_str() + cursor + 1, "%2d:%2d%n", &offset_hours, &offset_minutes, &consumed) == 2
            && consumed == 5) {
            cursor += 6;
        } else if (std::sscanf(text.c_str() + cursor + 1, "%2d%2d%n", &offset_hours, &offset_minutes, &consumed) == 2
                   && consumed == 4) {
            cursor += 5;
        } else {
            return std::nullopt;
        }
        offset_seconds = sign * (offset_hours * 3600L + offset_minutes * 60L);
    }
    if (cursor != text.size()) {
        return std::nullopt;
    }
    if (!days_valid(year, month, day) || hour > 23 || minute > 59 || second > 59) {
        return std::nullopt;
    }

    std::tm moment{};
    moment.tm_year = year - 1900;
    moment.tm_mon = month - 1;
    moment.tm_mday = day;
    moment.tm_hour = hour;
    moment.tm_min = minute;
    moment.tm_sec = second;
    moment.tm_isdst = -1;
    if (offset_seconds) {
        return static_cast<double>(core::platform::utc_epoch(moment)) - static_cast<double>(*offset_seconds) + fraction;
    }
    return static_cast<double>(mktime(&moment)) + fraction;
}

std::optional<double> session_first_stamp(const std::string& path)
{
    const auto bytes = core::files::read_bytes(path);
    if (!bytes) {
        return std::nullopt;
    }
    for (const auto& raw_line : core::text::splitlines(*bytes)) {
        const auto line = core::text::strip(raw_line);
        if (line.empty()) {
            continue;
        }
        const auto record = core::json::parse(line);
        if (!record || !record->is_object()) {
            continue;
        }
        const Value* stamp = core::json::member(&*record, "timestamp");
        if (!core::json::truthy(stamp)) {
            continue;
        }
        return parse_stamp(core::json::py_str(stamp));
    }
    return std::nullopt;
}

Value session_written_after(const std::string& harness_name, const std::string& cwd, std::optional<double> since)
{
    std::optional<double> newest;
    Value best(nullptr);
    for (const auto& session : harness::sessions(harness_name, cwd)) {
        const Value* mtime = core::json::member(&session, "mtime");
        if (mtime == nullptr || !mtime->is_number()) {
            continue;
        }
        const double written = mtime->get<double>();
        if ((!since || written >= *since - 2.0) && (!newest || written > *newest)) {
            newest = written;
            best = session;
        }
    }
    return best;
}

std::optional<std::string> resolve_output_session(const Value& job, double since)
{
    const std::string resume = text_of(core::json::member(&job, "resume"));
    if (!resume.empty()) {
        return resume;
    }
    try {
        const std::string name = text_of(core::json::member(&job, "name"));
        const Value live = ccbridge::fetch_sessions_for(name);
        const Value* info = core::json::member(&live, name);
        bool found = false;
        const Value* launch_args = core::json::member(info, "launch_args");
        const std::string session = session_from_launch_args(
            launch_args != nullptr ? *launch_args : Value::array(), found);
        if (found) {
            return session;
        }
    } catch (const std::exception&) {
    }
    const std::string harness_name = text_of(core::json::member(&job, "harness"));
    const std::string cwd = text_of(core::json::member(&job, "cwd"));
    Value session = session_created_after(harness_name, cwd, since);
    if (session.is_null()) {
        session = session_written_after(harness_name, cwd, since);
    }
    if (session.is_null()) {
        return std::nullopt;
    }
    return text_of(core::json::member(&session, "session_id"));
}

bool hub_stopped(const std::string& name)
{
    try {
        const Value sessions = ccbridge::fetch_sessions_for(name);
        const Value* info = ccbridge::hub_info(sessions, name);
        return info == nullptr || !core::json::truthy(core::json::member(info, "alive"));
    } catch (const std::exception&) {
        return false;
    }
}

bool trust_dialog_open(const std::string& name, double timeout_seconds)
{
    const auto started = Clock::now();
    while (true) {
        const std::string pane = ccbridge::capture(name);
        if (has_marker(pane, config::trust_text) && has_marker(pane, config::trust_hint)) {
            return true;
        }
        if (std::chrono::duration<double>(Clock::now() - started).count() >= timeout_seconds) {
            return false;
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(300));
    }
}

bool is_busy(const std::string& harness_name, const std::string& pane)
{
    try {
        return harness::pane_busy(harness_name, pane);
    } catch (const std::exception&) {
        return false;
    }
}

std::string pane_fingerprint(const std::string& pane)
{
    std::string letters;
    for (const unsigned char c : pane) {
        if (std::isalpha(c)) {
            letters.push_back(static_cast<char>(std::tolower(c)));
        }
    }
    return letters;
}

bool local_command_done(const std::string& harness_name, const std::string& prompt, const std::string& pane)
{
    if (!prompt.starts_with('/') || is_busy(harness_name, pane)) {
        return false;
    }
    const auto found = pane.rfind(prompt);
    if (found == std::string::npos) {
        return false;
    }
    return has_marker(pane.substr(found + prompt.size()), "⎿");
}

class OutputWriter {
public:
    OutputWriter(const Value& job, double started)
        : job_(job)
        , started_(started)
        , resume_(text_of(core::json::member(&job, "resume")))
    {
    }

    void append(const std::string& kind, const std::string& text, Value fields = Value::object())
    {
        ensure();
        if (!bound_ && epoch_now() - bound_at_ >= 1.0) {
            bound_at_ = epoch_now();
            bind_to_session();
        }
        writer_->append(kind, text, std::nullopt, std::move(fields));
    }

    void finish(const std::string& status, bool acked, const Value& tail)
    {
        ensure();
        if (!bound_) {
            bind_to_session();
        }
        Value fields = Value::object();
        fields["status"] = status;
        fields["duration_s"] = core::clock::round_to(epoch_now() - started_, 1);
        fields["acked"] = acked;
        fields["pane_tail"] = tail;
        writer_->append("result", "", std::nullopt, fields);
        writer_->flush();
    }

    std::string path() const
    {
        return writer_->path().string();
    }

    std::string session() const
    {
        return writer_->session();
    }

    bool bound() const
    {
        return bound_;
    }

private:
    void ensure()
    {
        if (!writer_) {
            const std::string cwd = text_of(core::json::member(&job_, "cwd"));
            writer_ = std::make_unique<journal::Journal>(
                text_of(core::json::member(&job_, "name")), cwd.empty() ? config::root_dir().string() : cwd,
                text_of(core::json::member(&job_, "harness")), optional_text(resume_));
            bound_ = !resume_.empty();
        }
    }

    void bind_to_session()
    {
        const auto found = resolve_output_session(job_, started_);
        if (found && !found->empty()) {
            writer_->bind(found);
            bound_ = true;
        }
    }

    const Value& job_;
    double started_;
    std::string resume_;
    std::unique_ptr<journal::Journal> writer_;
    bool bound_ = false;
    double bound_at_ = 0.0;
};

}

Value session_created_after(const std::string& harness_name, const std::string& cwd, double since)
{
    std::optional<double> best_stamp;
    Value best(nullptr);
    for (const auto& session : harness::sessions(harness_name, cwd)) {
        const auto first = session_first_stamp(text_of(core::json::member(&session, "path")));
        if (first && *first >= since - 2.0 && (!best_stamp || *first < *best_stamp)) {
            best_stamp = first;
            best = session;
        }
    }
    return best;
}

std::string websocket_target(const std::string& name, const std::string& cwd, const std::string& harness_name,
                             const std::string& resume, bool continue_last, bool fork, const std::string& model)
{
    std::string query = "session=" + url_encode(name) + "&harness=" + url_encode(harness_name)
        + "&mode=tagged&kinds=" + url_encode("text,tool,you");
    if (!cwd.empty()) {
        query += "&cwd=" + url_encode(cwd);
    }
    if (!resume.empty()) {
        query += "&resume=" + url_encode(resume);
    }
    if (continue_last) {
        query += "&continue=1";
    }
    if (fork && (!resume.empty() || continue_last)) {
        query += "&fork=1";
    }
    if (!model.empty()) {
        query += "&model=" + url_encode(model);
    }
    return "/ws?" + query;
}

namespace {

std::string target_of(const Value& job)
{
    return websocket_target(text_of(core::json::member(&job, "name")), text_of(core::json::member(&job, "cwd")),
                            text_of(core::json::member(&job, "harness")), text_of(core::json::member(&job, "resume")),
                            core::json::truthy(core::json::member(&job, "continue")),
                            core::json::truthy(core::json::member(&job, "fork")),
                            text_of(core::json::member(&job, "model")));
}

bool cancelled_now(const TurnOptions& options)
{
    return options.cancelled && options.cancelled->load();
}

bool input_idle(const std::string& harness_name, const std::string& pane)
{
    try {
        return harness::pane_ready(harness_name, pane) && !harness::pane_busy(harness_name, pane)
            && !harness::pane_queued(harness_name, pane);
    } catch (const std::exception&) {
        return false;
    }
}

bool input_settled(const std::string& harness_name, const std::string& name, const TurnOptions& options,
                   websocket::Client& peer)
{
    const double begun = epoch_now();
    std::string seen;
    double changed = begun;
    while (epoch_now() - begun < config::launch_ready_timeout && !cancelled_now(options)) {
        const std::string pane = ccbridge::capture(name);
        if (has_marker(pane, config::trust_text)) {
            return false;
        }
        const std::string print = pane_fingerprint(pane);
        if (print != seen) {
            seen = print;
            changed = epoch_now();
        } else if (input_idle(harness_name, pane) && epoch_now() - changed >= config::pane_settle) {
            return true;
        }
        const auto wait = std::chrono::milliseconds(static_cast<long>(config::pane_probe_interval * 1000.0));
        if (peer.next(wait).kind == websocket::EventKind::closed) {
            return false;
        }
    }
    return false;
}

bool live_hub_resumes(const std::string& name, const Value& job)
{
    const std::string resume = text_of(core::json::member(&job, "resume"));
    if (resume.empty() || core::json::truthy(core::json::member(&job, "fork"))) {
        return false;
    }
    try {
        const Value live = ccbridge::fetch_sessions_for(name);
        const Value* info = ccbridge::hub_info(live, name);
        const Value* launch_args = core::json::member(info, "launch_args");
        if (info == nullptr || !core::json::truthy(core::json::member(info, "alive")) || launch_args == nullptr
            || !launch_args->is_array() || launch_args->size() != 2) {
            return false;
        }
        bool found = false;
        const std::string running = session_from_launch_args(*launch_args, found);
        const std::string model = text_of(core::json::member(&job, "model"));
        return found && running == resume && (model.empty() || model == text_of(core::json::member(info, "model")));
    } catch (const std::exception&) {
        return false;
    }
}

std::unique_ptr<websocket::Client> connect_peer(const std::string& name, const std::string& harness_name,
                                                const Value& launch, const TurnOptions& options)
{
    const bool resuming = core::json::truthy(core::json::member(&launch, "resume"))
        || core::json::truthy(core::json::member(&launch, "continue"));
    if (resuming && !live_hub_resumes(name, launch)) {
        ccbridge::retire_hub(name);
    }
    const bool existing = ccbridge::hub_exists(name);
    if (options.trust && !existing && !remote::is_remote(name)) {
        trust::accept_folder(harness_name, text_of(core::json::member(&launch, "cwd")));
    }
    const remote::Endpoint bridge = remote::endpoint(name);
    auto peer = std::make_unique<websocket::Client>(bridge.host, bridge.port, target_of(launch));
    if (!existing && !input_settled(harness_name, name, options, *peer)
        && has_marker(ccbridge::capture(name), config::trust_text)) {
        std::cerr << "[orch] " << name << ": folder-trust dialog is open; a person must confirm it in the pane\n";
    }
    if (peer->closed() && ccbridge::hub_exists(name)) {
        peer = std::make_unique<websocket::Client>(bridge.host, bridge.port, target_of(launch));
    }
    return peer;
}

std::string relaunch_session(const Value& job, const std::string& bound_session)
{
    const std::string resume = text_of(core::json::member(&job, "resume"));
    if (!core::json::truthy(core::json::member(&job, "fork")) && !resume.empty()) {
        return resume;
    }
    return bound_session;
}

bool acknowledges_delivery(std::string_view payload)
{
    constexpr std::array<std::string_view, 6> session_noise{
        "<local-command-caveat>", "<local-command-stdout>", "<command-name>", "<command-message>",
        "<task-notification>", "This session is being continued from a previous conversation"};
    return std::ranges::none_of(session_noise, [payload](std::string_view prefix) { return payload.starts_with(prefix); });
}

enum class DeliveryStep {
    wait,
    submit,
    resend,
    relaunch,
    undelivered,
};

DeliveryStep delivery_step(const std::string& harness_name, const std::string& pane, bool settled, bool seen_ready,
                           double since_send, double since_first_send, int retries, bool can_relaunch)
{
    const DeliveryStep escalate = can_relaunch ? DeliveryStep::relaunch : DeliveryStep::undelivered;
    if (is_busy(harness_name, pane)) {
        return DeliveryStep::wait;
    }
    bool ready = false;
    bool queued = false;
    std::string held;
    try {
        ready = harness::pane_ready(harness_name, pane);
        queued = harness::pane_queued(harness_name, pane);
        held = harness::pane_input(harness_name, pane);
    } catch (const std::exception&) {
    }
    if (!settled || !ready) {
        return seen_ready && since_first_send >= config::launch_ready_timeout ? escalate : DeliveryStep::wait;
    }
    if (since_send >= config::prompt_retry_after && !queued && retries < config::prompt_retries) {
        return held.empty() ? DeliveryStep::resend : DeliveryStep::submit;
    }
    return since_first_send >= config::turn_start_timeout ? escalate : DeliveryStep::wait;
}

LockWaitNotice announce_lock_wait(const std::string& name)
{
    return [name](const Value& holder) {
        std::cerr << "[orch] " << name << ": waiting for the session lock; " << describe_lock_holder(name, holder)
                  << "\n";
    };
}

void record_latest(Value& result, const Value& job)
{
    const bool fork = core::json::truthy(core::json::member(&job, "fork"));
    if (!fork && !core::json::truthy(core::json::member(&job, "record_latest"))) {
        return;
    }
    const std::string harness_name = text_of(core::json::member(&job, "harness"));
    const std::string cwd = text_of(core::json::member(&job, "cwd"));
    const Value session = projects::latest_session(harness_name, cwd);
    if (session.is_null()) {
        return;
    }
    const std::string session_id = text_of(core::json::member(&session, "session_id"));
    state::record_project(text_of(core::json::member(&job, "name")), cwd, session_id, harness_name);
    result[fork ? "forked_session" : "resolved_session"] = session_id;
}

}

Value run_job(const Value& job, const TurnOptions& options)
{
    const std::string name = text_of(core::json::member(&job, "name"));
    const std::string harness_name = text_of(core::json::member(&job, "harness"));
    const std::string prompt = text_of(core::json::member(&job, "prompt"));
    ccbridge::ensure_server();
    const double started = epoch_now();
    OutputWriter output(job, started);

    output.append("instruct", prompt);

    std::vector<std::string> text_parts;
    std::vector<std::string> final_parts;
    Value tool_names = Value::array();
    std::string status = "died";
    bool acked = false;
    std::vector<std::string> tail;
    const auto deadline_of = [&](double seconds) {
        return started + seconds;
    };

    std::string delivery = "sent";
    {
        SessionLock lock(name, options.timing.lock_wait, options.cancelled.get(), announce_lock_wait(name));
        if (options.lock_held) {
            options.lock_held->store(true);
        }
        std::unique_ptr<websocket::Client> peer = connect_peer(name, harness_name, job, options);
        peer->send_text(prompt);
        double sent = epoch_now();
        double first_sent = sent;
        int retries = 0;
        int reconnects = 0;
        Value launched = job;
        bool relaunched = false;
        double last = epoch_now();
        std::string pane_seen;
        double pane_changed = epoch_now();
        std::string delivery_seen;
        bool delivery_settled = false;
        std::optional<double> ready_at;
        double next_pane_check = epoch_now() + config::poll_interval - config::cancel_check_interval;

        while (true) {
            if (options.cancelled && options.cancelled->load()) {
                status = "cancelled";
                break;
            }
            const double remaining = deadline_of(options.timing.timeout) - epoch_now();
            if (remaining <= 0) {
                status = "timeout";
                break;
            }
            const auto wait = std::min({remaining, config::poll_interval,
                                        options.cancelled ? config::cancel_check_interval : config::poll_interval});
            const auto event = peer->next(std::chrono::milliseconds(static_cast<long>(wait * 1000.0)));
            if (event.kind == websocket::EventKind::timeout) {
                const double now = epoch_now();
                if (now < next_pane_check) {
                    continue;
                }
                next_pane_check = now + config::poll_interval - config::cancel_check_interval;
                if (hub_stopped(name)) {
                    status = "stopped";
                    break;
                }
                if (now - sent >= config::local_command_settle) {
                    const std::string pane = ccbridge::capture(name);
                    if (local_command_done(harness_name, prompt, pane)) {
                        tail = ccbridge::pane_tail(pane);
                        status = "turn_end";
                        break;
                    }
                }
                const bool turn_started = acked || !text_parts.empty() || !tool_names.empty();
                if (!turn_started) {
                    const std::string pane = ccbridge::capture(name);
                    const std::string print = pane_fingerprint(pane);
                    delivery_settled = print == delivery_seen;
                    delivery_seen = print;
                    if (!ready_at && delivery_settled && input_idle(harness_name, pane)) {
                        ready_at = now;
                    }
                    const double counted_from = ready_at.value_or(now);
                    const std::string session = relaunch_session(job, output.bound() ? output.session() : "");
                    const DeliveryStep step = delivery_step(
                        harness_name, pane, delivery_settled, ready_at.has_value(), now - std::max(sent, counted_from),
                        now - std::max(first_sent, counted_from), retries, !relaunched && !session.empty());
                    if (step == DeliveryStep::submit || step == DeliveryStep::resend) {
                        peer->send_text(step == DeliveryStep::submit ? std::string(config::submit_key) : prompt);
                        delivery = step == DeliveryStep::submit ? "submitted" : "resent";
                        sent = now;
                        last = now;
                        ++retries;
                    } else if (step == DeliveryStep::relaunch) {
                        peer->close();
                        Value again = job;
                        again["resume"] = session;
                        again.erase("continue");
                        again.erase("fork");
                        ccbridge::retire_hub(name);
                        peer = connect_peer(name, harness_name, again, options);
                        launched = again;
                        peer->send_text(prompt);
                        delivery = "relaunched";
                        relaunched = true;
                        retries = 0;
                        sent = first_sent = last = epoch_now();
                        delivery_seen.clear();
                        ready_at.reset();
                    } else if (step == DeliveryStep::undelivered) {
                        tail = ccbridge::pane_tail(pane);
                        status = "undelivered";
                        break;
                    }
                    continue;
                }
                if (options.timing.idle_exit > 0 && now - last >= options.timing.idle_exit) {
                    const std::string pane = ccbridge::capture(name);
                    if (!is_busy(harness_name, pane)) {
                        tail = ccbridge::pane_tail(pane);
                        status = "blocked";
                        break;
                    }
                }
                if (options.timing.stall_exit > 0) {
                    const std::string fingerprint = pane_fingerprint(ccbridge::capture(name));
                    if (fingerprint != pane_seen) {
                        pane_seen = fingerprint;
                        pane_changed = now;
                    } else if (now - pane_changed >= options.timing.stall_exit) {
                        tail = ccbridge::pane_tail(ccbridge::capture(name));
                        status = "stalled";
                        break;
                    }
                }
                continue;
            }
            if (event.kind == websocket::EventKind::closed) {
                const bool turn_started = acked || !text_parts.empty() || !tool_names.empty();
                if (!turn_started && reconnects < config::prompt_retries && ccbridge::hub_exists(name)) {
                    ++reconnects;
                    const remote::Endpoint bridge = remote::endpoint(name);
                    peer = std::make_unique<websocket::Client>(bridge.host, bridge.port, target_of(launched));
                    continue;
                }
                status = "died";
                break;
            }
            const std::string& frame = event.text;
            last = epoch_now();
            if (frame.empty() || frame == "e:") {
                status = frame == "e:" ? "turn_end" : "died";
                break;
            }
            if (frame.size() > 1 && frame[1] == ':' && (frame[0] == 't' || frame[0] == 'u' || frame[0] == 'y')) {
                const std::string payload = frame.substr(2);
                if (frame[0] == 't') {
                    text_parts.push_back(payload);
                    final_parts.push_back(payload);
                    output.append("text", payload);
                } else if (frame[0] == 'u') {
                    tool_names.push_back(payload);
                    final_parts.clear();
                    output.append("tool", payload);
                } else {
                    acked = acked || acknowledges_delivery(payload);
                    final_parts.clear();
                    output.append("you", payload);
                }
            } else {
                text_parts.push_back(frame);
                output.append("raw", frame);
            }
        }
        peer->close();
    }

    if (status == "timeout" || status == "blocked" || status == "stalled" || status == "undelivered") {
        tail = ccbridge::pane_tail(ccbridge::capture(name));
    }
    Value tail_value = Value::array();
    for (const auto& line : tail) {
        tail_value.push_back(line);
    }
    output.finish(status, acked, tail_value);
    if (output.bound()) {
        mark_followed(harness_name, text_of(core::json::member(&job, "cwd")), output.session());
    }

    std::string response;
    for (const auto& part : final_parts) {
        response += part;
    }
    if (core::text::strip(response).empty()) {
        response.clear();
        for (const auto& part : text_parts) {
            response += part;
        }
    }

    Value result = Value::object();
    result["name"] = name;
    result["harness"] = harness_name;
    result["cwd"] = text_of(core::json::member(&job, "cwd"));
    if (const std::string model = text_of(core::json::member(&job, "model")); !model.empty()) {
        result["model"] = model;
    }
    result["status"] = status;
    result["text"] = response;
    result["acked"] = acked;
    result["delivery"] = delivery;
    result["pane_tail"] = tail_value;
    result["tool_names"] = tool_names;
    result["duration_s"] = core::clock::round_to(epoch_now() - started, 1);
    result["output_path"] = output.path();
    result["output_session"] = output.session();
    if (output.bound()) {
        state::record_project(name, text_of(core::json::member(&job, "cwd")), output.session(),
                              harness_name.empty() ? std::nullopt : std::optional<std::string>(harness_name));
    }
    record_latest(result, job);
    return result;
}

Value start_one(const Value& job, double settle, bool trust, double lock_wait)
{
    const std::string name = text_of(core::json::member(&job, "name"));
    const bool resuming = core::json::truthy(core::json::member(&job, "resume"))
        || core::json::truthy(core::json::member(&job, "continue"));
    bool trusted = false;
    bool restarted = false;
    ccbridge::ensure_server();
    {
        SessionLock lock(name, lock_wait, nullptr, announce_lock_wait(name));
        if (resuming) {
            ccbridge::retire_hub(name);
        }
        bool existing = ccbridge::hub_exists(name);
        if (existing && !resuming) {
            const Value live = ccbridge::fetch_sessions_for(name);
            const Value* info = core::json::member(&live, name);
            const Value* launch_args = core::json::member(info, "launch_args");
            if (launch_args != nullptr && resumes_saved_session(*launch_args)) {
                ccbridge::retire_hub(name);
                existing = false;
                restarted = true;
            }
        }
        if (trust && !existing && !remote::is_remote(name)) {
            trust::accept_folder(text_of(core::json::member(&job, "harness")), text_of(core::json::member(&job, "cwd")));
        }
        const remote::Endpoint bridge = remote::endpoint(name);
        websocket::Client peer(bridge.host, bridge.port, target_of(job));
        if (trust && !existing) {
            trusted = !trust_dialog_open(name, 4.0);
        }
        std::this_thread::sleep_for(std::chrono::duration<double>(settle));
        peer.close();
    }

    Value result = job;
    result["trusted"] = trusted;
    result["restarted"] = restarted;
    record_latest(result, job);
    return result;
}

namespace {

constexpr std::size_t follow_read_piece = 4u << 20;
constexpr std::uintmax_t follow_read_per_tick = 64u << 20;

struct PeerFollow {
    std::string transcript;
    std::string session_id;
    std::uintmax_t offset = 0;
    std::string pending;
    bool was_locked = false;
    std::uintmax_t saved = 0;
    std::unique_ptr<journal::Journal> writer;
};

std::map<std::string, PeerFollow> followed_peers;
std::map<std::string, std::string> follow_failures;
core::platform::LockHandle follower_handle = core::platform::no_lock;

bool owns_follower_role()
{
    if (follower_handle != core::platform::no_lock) {
        return true;
    }
    std::filesystem::create_directories(config::locks_dir());
    const auto handle = core::platform::lock_open(config::locks_dir() / "follower.lock");
    if (handle == core::platform::no_lock) {
        return false;
    }
    if (!core::platform::lock_try(handle)) {
        core::platform::lock_release(handle);
        return false;
    }
    follower_handle = handle;
    return true;
}

bool job_holds(const std::string& name)
{
    const auto probe = core::platform::lock_open(config::locks_dir() / (name + ".lock"));
    if (probe == core::platform::no_lock) {
        return false;
    }
    const bool free = core::platform::lock_try(probe);
    core::platform::lock_release(probe);
    return !free;
}

std::filesystem::path follow_mark_file(const std::string& session_id)
{
    return config::orch_dir() / "follow" / (session_id + ".json");
}

std::optional<std::uintmax_t> saved_follow_offset(const std::string& session_id, const std::string& transcript)
{
    const auto bytes = core::files::read_bytes(follow_mark_file(session_id));
    const auto parsed = bytes ? core::json::parse(*bytes) : std::nullopt;
    if (!parsed || !parsed->is_object() || text_of(core::json::member(&*parsed, "transcript")) != transcript) {
        return std::nullopt;
    }
    const Value* offset = core::json::member(&*parsed, "offset");
    if (offset == nullptr || !offset->is_number_unsigned()) {
        return std::nullopt;
    }
    return offset->get<std::uintmax_t>();
}

void save_follow_offset(const std::string& session_id, const std::string& transcript, std::uintmax_t offset)
{
    const auto target = follow_mark_file(session_id);
    const auto staged = std::filesystem::path(target.string() + ".tmp-" + std::to_string(core::platform::current_process()));
    Value record = Value::object();
    record["transcript"] = transcript;
    record["offset"] = offset;
    core::files::write_bytes(staged, core::json::dumps(record));
    std::error_code failed;
    std::filesystem::rename(staged, target, failed);
    if (failed) {
        std::filesystem::remove(staged, failed);
    }
}

std::string transcript_of(const std::string& harness_name, const std::string& cwd, const std::string& session_id)
{
    for (const auto& session : harness::sessions(harness_name, cwd)) {
        if (text_of(core::json::member(&session, "session_id")) == session_id) {
            return text_of(core::json::member(&session, "path"));
        }
    }
    try {
        const auto found = harness::find(harness_name, session_id);
        return found ? text_of(core::json::member(&*found, "path")) : std::string();
    } catch (const std::exception&) {
        return "";
    }
}

void persist(PeerFollow& follow)
{
    const std::uintmax_t consumed = follow.offset - follow.pending.size();
    if (consumed != follow.saved) {
        save_follow_offset(follow.session_id, follow.transcript, consumed);
        follow.saved = consumed;
    }
}

void skip_to(PeerFollow& follow, std::uintmax_t size)
{
    follow.offset = size;
    follow.pending.clear();
}

void map_assistant(journal::Journal& writer, const Value* content)
{
    if (content == nullptr || !content->is_array()) {
        return;
    }
    for (const auto& block : *content) {
        const std::string block_type = text_of(core::json::member(&block, "type"));
        if (block_type == "text") {
            writer.append("text", text_of(core::json::member(&block, "text")));
        } else if (block_type == "tool_use") {
            writer.append("tool", text_of(core::json::member(&block, "name")));
        }
    }
}

void map_record(journal::Journal& writer, const Value& record)
{
    const std::string type = text_of(core::json::member(&record, "type"));
    const Value* message = core::json::member(&record, "message");
    if (type == "assistant") {
        map_assistant(writer, core::json::member(message, "content"));
    } else if (type == "user") {
        const Value* content = core::json::member(message, "content");
        if (content != nullptr && content->is_string()) {
            writer.append("you", text_of(content));
        }
    } else if (type == "system" && text_of(core::json::member(&record, "subtype")) == "turn_duration") {
        const Value* duration = core::json::member(&record, "durationMs");
        const double seconds = duration != nullptr && duration->is_number() ? duration->get<double>() / 1000.0 : 0.0;
        Value fields = Value::object();
        fields["status"] = "turn_end";
        fields["duration_s"] = core::clock::round_to(seconds, 1);
        fields["acked"] = false;
        fields["pane_tail"] = Value::array();
        writer.append("result", "", std::nullopt, fields);
    }
}

void map_line(journal::Journal& writer, std::string_view line)
{
    const auto record = core::json::parse(line);
    if (record && record->is_object()) {
        map_record(writer, *record);
    }
}

void read_new_records(PeerFollow& follow, std::uintmax_t size)
{
    if (size < follow.offset) {
        skip_to(follow, size);
        return;
    }
    if (size == follow.offset) {
        return;
    }
    std::ifstream stream(follow.transcript, std::ios::binary);
    if (!stream) {
        return;
    }
    stream.seekg(static_cast<std::streamoff>(follow.offset));
    const std::uintmax_t limit = std::min(size, follow.offset + follow_read_per_tick);
    std::string piece;
    while (follow.offset < limit) {
        piece.resize(static_cast<std::size_t>(std::min<std::uintmax_t>(limit - follow.offset, follow_read_piece)));
        stream.read(piece.data(), static_cast<std::streamsize>(piece.size()));
        const auto got = static_cast<std::size_t>(stream.gcount());
        if (got == 0) {
            break;
        }
        follow.offset += got;
        std::string_view fresh(piece.data(), got);
        for (std::size_t end = fresh.find('\n'); end != std::string_view::npos; end = fresh.find('\n')) {
            if (follow.pending.empty()) {
                map_line(*follow.writer, fresh.substr(0, end));
            } else {
                follow.pending.append(fresh.substr(0, end));
                map_line(*follow.writer, follow.pending);
                follow.pending.clear();
            }
            fresh.remove_prefix(end + 1);
        }
        follow.pending.append(fresh);
    }
    follow.writer->flush();
}

bool follow_one(const std::string& name, const Value& info)
{
    const std::string harness_name = text_of(core::json::member(&info, "harness"));
    const std::string cwd = text_of(core::json::member(&info, "cwd"));
    if (!core::json::truthy(core::json::member(&info, "alive")) || !harness::is_claude_family(harness_name)
        || cwd.empty()) {
        return false;
    }
    bool found = false;
    const Value* launch_args = core::json::member(&info, "launch_args");
    std::string session_id =
        session_from_launch_args(launch_args != nullptr ? *launch_args : Value::array(), found);
    if (!found) {
        const Value live = session_written_after(harness_name, cwd, std::nullopt);
        session_id = text_of(core::json::member(&live, "session_id"));
    }
    if (session_id.empty()) {
        return false;
    }
    const std::string transcript = transcript_of(harness_name, cwd, session_id);
    if (transcript.empty()) {
        return false;
    }
    const auto file = core::files::stat(transcript);
    if (!file) {
        return false;
    }

    PeerFollow& follow = followed_peers[name];
    if (follow.transcript != transcript) {
        const auto saved = saved_follow_offset(session_id, transcript);
        const std::uintmax_t start = saved && *saved <= file->size ? *saved : file->size;
        follow = PeerFollow{transcript, session_id, start, "", false, saved ? *saved : 0,
                            std::make_unique<journal::Journal>(name, cwd, harness_name, session_id)};
    }
    if (job_holds(name)) {
        skip_to(follow, file->size);
        follow.was_locked = true;
    } else if (follow.was_locked) {
        skip_to(follow, file->size);
        follow.was_locked = false;
    } else {
        read_new_records(follow, file->size);
    }
    persist(follow);
    return true;
}

}

void mark_followed(const std::string& harness_name, const std::string& cwd, const std::string& session_id)
{
    try {
        if (!harness::is_claude_family(harness_name) || session_id.empty()) {
            return;
        }
        const std::string transcript = transcript_of(harness_name, cwd, session_id);
        const auto file = transcript.empty() ? std::nullopt : core::files::stat(transcript);
        if (!file) {
            return;
        }
        const auto saved = saved_follow_offset(session_id, transcript);
        if (!saved || *saved < file->size) {
            save_follow_offset(session_id, transcript, file->size);
        }
    } catch (const std::exception&) {
    }
}

void follow_peers()
{
    Value peers;
    try {
        if (!owns_follower_role()) {
            return;
        }
        peers = ccbridge::fetch_local_sessions();
    } catch (const std::exception&) {
        return;
    }
    std::set<std::string> tracked;
    for (const auto& [name, info] : peers.items()) {
        try {
            if (follow_one(name, info)) {
                tracked.insert(name);
            }
            follow_failures.erase(name);
        } catch (const std::exception& failure) {
            tracked.insert(name);
            if (follow_failures[name] != failure.what()) {
                follow_failures[name] = failure.what();
                std::cerr << "hyperagent: following " << name << " failed: " << failure.what() << "\n";
            }
        }
    }
    std::erase_if(followed_peers, [&tracked](const auto& entry) { return !tracked.contains(entry.first); });
}

}
