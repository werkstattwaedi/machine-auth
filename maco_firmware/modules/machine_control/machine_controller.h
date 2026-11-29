// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

#pragma once

#include <atomic>
#include <optional>

#include "async_util/status_coro_task.h"
#include "maco_firmware/modules/app_state/session_controller.h"
#include "maco_firmware/modules/app_state/session_fsm.h"
#include "maco_firmware/modules/machine_control/machine_toggle.h"
#include "pw_allocator/allocator.h"
#include "pw_async2/coro.h"
#include "pw_async2/dispatcher.h"
#include "pw_async2/time_provider.h"
#include "pw_chrono/system_clock.h"
#include "pw_sync/lock_annotations.h"
#include "pw_sync/mutex.h"

namespace maco::machine_control {

/// Drives the machine toggle based on session state.
///
/// Implements SessionObserver: enables toggle on session start,
/// disables on session end. Runs as a long-lived polling coroutine
/// that processes toggle commands asynchronously, avoiding task
/// lifetime issues from replacing in-flight coroutines.
///
/// Also implements BillableDurationSource: it accumulates the time the
/// machine reports "running" during a session, so checkout can bill only
/// in-use time. For a machine whose sensor mirrors the toggle (relay), this
/// equals the session duration; for the laser it equals cutting time.
class MachineController : public app_state::SessionObserver,
                         public app_state::BillableDurationSource,
                         public app_state::MachineRunningSource {
 public:
  MachineController(
      MachineToggle& toggle,
      pw::async2::TimeProvider<pw::chrono::SystemClock>& time_provider,
      pw::allocator::Allocator& allocator);

  void Start(pw::async2::Dispatcher& dispatcher);

  /// Keep the toggle energized for a session resumed across an involuntary
  /// reset. The controller boots with a fail-safe pending Disable (see
  /// `pending_command_`); when `RecoverOrphanedSession` resumes a session
  /// whose latching relay is still ON, call this before `Start()` so the
  /// boot default does not switch it back off.
  void KeepToggleEnabledForResume() {
    pending_command_.store(Command::kEnable, std::memory_order_relaxed);
  }

  /// Returns true if the toggle is currently enabled.
  bool IsToggleEnabled() const { return toggle_.IsEnabled(); }

  /// Returns true if the sensor reports the machine is running.
  bool IsMachineRunning() const override {
    return machine_running_.load(std::memory_order_relaxed);
  }

  /// Called by MachineSensor when the running state changes.
  void OnMachineRunning(bool running);

  /// Called by sensors that report activity apart from billable use.
  void OnMachineActivity(app_state::MachineActivity activity) {
    activity_.store(activity, std::memory_order_relaxed);
    activity_reported_.store(true, std::memory_order_relaxed);
  }

  app_state::MachineActivity Activity() const override {
    if (!activity_reported_.load(std::memory_order_relaxed)) {
      return IsMachineRunning() ? app_state::MachineActivity::kActive
                                : app_state::MachineActivity::kIdle;
    }
    return activity_.load(std::memory_order_relaxed);
  }

  /// Invoked (on the dispatcher) when switching the machine on fails, so the
  /// session can end instead of running on a machine that has no power.
  void SetOnEnableFailed(pw::Function<void()> callback) {
    on_enable_failed_ = std::move(callback);
  }

  void OnSessionStarted(const app_state::SessionInfo& session) override;
  void OnSessionEnded(const app_state::SessionInfo& session,
                      const app_state::MachineUsage& usage) override;

  // BillableDurationSource: accumulated in-use time for the current session,
  // including any in-progress running interval. Thread-safe (read from the
  // dispatcher at checkout and from the UI render thread for the timer).
  pw::chrono::SystemClock::duration BillableElapsed() const override;

 private:
  enum class Command : uint8_t { kNone, kEnable, kDisable };

  pw::async2::Coro<pw::Status> Run(pw::async2::CoroContext );

  MachineToggle& toggle_;
  pw::async2::TimeProvider<pw::chrono::SystemClock>& time_provider_;
  // Fail-safe boot default: drive the latching relay OFF on the first Run
  // poll unless a resumed session overrides it (KeepToggleEnabledForResume).
  // The relay holds its last state with no power, so after a power outage or
  // an OTA-while-running the machine could otherwise re-energize unattended,
  // unauthenticated, and unbilled. Disable() is a no-op when already off, so
  // this costs nothing on a clean boot.
  std::atomic<Command> pending_command_{Command::kDisable};
  // A failed Disable is retried at this interval until it lands (Run only).
  static constexpr auto kDisableRetryInterval = std::chrono::seconds(30);
  std::optional<pw::chrono::SystemClock::time_point> retry_disable_at_;
  std::atomic<bool> machine_running_{false};
  std::atomic<app_state::MachineActivity> activity_{
      app_state::MachineActivity::kIdle};
  std::atomic<bool> activity_reported_{false};
  pw::Function<void()> on_enable_failed_;

  // In-use accumulator. Written from the session-observer callbacks (main
  // dispatcher) and the machine-running callback (the xTool sensor's poll
  // thread), read by BillableElapsed() from the dispatcher and the UI render
  // thread — so it must be mutex-guarded. Reset on session start;
  // running_since_ holds the start of the current running interval, if any.
  mutable pw::sync::Mutex accumulator_mutex_;
  pw::chrono::SystemClock::duration accumulated_in_use_
      PW_GUARDED_BY(accumulator_mutex_){};
  std::optional<pw::chrono::SystemClock::time_point> running_since_
      PW_GUARDED_BY(accumulator_mutex_);

  pw::async2::CoroContext coro_cx_;
  std::optional<maco::async_util::StatusCoroTask> task_;
};

}  // namespace maco::machine_control
