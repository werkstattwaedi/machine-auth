// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

#include "maco_firmware/modules/machine_control/machine_controller.h"

#include "gtest/gtest.h"
#include "maco_firmware/modules/machine_control/mock/mock_machine_sensor.h"
#include "maco_firmware/modules/machine_control/mock/mock_machine_toggle.h"
#include "pw_allocator/testing.h"
#include "pw_async2/basic_dispatcher.h"
#include "pw_assert/check.h"
#include "pw_async2/simulated_time_provider.h"

namespace maco::machine_control {
namespace {

using namespace std::chrono_literals;

class MachineControllerTest : public ::testing::Test {
 protected:
  void SetUp() override {
    PW_CHECK_OK(toggle_.Init());
    controller_.emplace(toggle_, time_provider_, test_allocator_);
  }

  // Advance to the next timer expiration and run the dispatcher so the
  // controller's Run() coroutine processes any pending commands.
  void Tick() {
    time_provider_.AdvanceUntilNextExpiration();
    dispatcher_.RunUntilStalled();
  }

  // Start the controller coroutine and run until it stalls (waiting on timer).
  void StartController() {
    controller_->Start(dispatcher_);
    dispatcher_.RunUntilStalled();
  }

  pw::allocator::test::AllocatorForTest<4096> test_allocator_;
  pw::async2::SimulatedTimeProvider<pw::chrono::SystemClock> time_provider_;
  pw::async2::BasicDispatcher dispatcher_;
  MockMachineToggle toggle_;
  std::optional<MachineController> controller_;
};

// --- OnMachineRunning (sensor callback) ---

TEST_F(MachineControllerTest, InitiallyNotRunning) {
  EXPECT_FALSE(controller_->IsMachineRunning());
}

TEST_F(MachineControllerTest, OnMachineRunningUpdatesState) {
  controller_->OnMachineRunning(true);
  EXPECT_TRUE(controller_->IsMachineRunning());

  controller_->OnMachineRunning(false);
  EXPECT_FALSE(controller_->IsMachineRunning());
}

TEST_F(MachineControllerTest, OnMachineRunningIdempotent) {
  controller_->OnMachineRunning(true);
  controller_->OnMachineRunning(true);
  EXPECT_TRUE(controller_->IsMachineRunning());
}

// --- Session observer: toggle enable/disable ---

TEST_F(MachineControllerTest, SessionStartEnablesToggle) {
  StartController();

  app_state::SessionInfo session;
  session.user_label = "TestUser";
  controller_->OnSessionStarted(session);

  Tick();

  EXPECT_TRUE(toggle_.IsEnabled());
  EXPECT_EQ(toggle_.toggle_count(), 1u);
}

TEST_F(MachineControllerTest, SessionEndDisablesToggle) {
  StartController();

  app_state::SessionInfo session;
  session.user_label = "TestUser";
  controller_->OnSessionStarted(session);
  Tick();

  app_state::MachineUsage usage;
  usage.reason = app_state::CheckoutReason::kSelfCheckout;
  controller_->OnSessionEnded(session, usage);
  Tick();

  EXPECT_FALSE(toggle_.IsEnabled());
  EXPECT_EQ(toggle_.toggle_count(), 2u);
}

// P0-4: the controller boots with a fail-safe pending Disable so a latching
// relay left ON across a power outage / OTA-while-running is de-energized on
// startup rather than re-energizing the machine unattended and unbilled.
TEST_F(MachineControllerTest, BootDefaultDisablesLatchedRelay) {
  // Simulate a relay still latched ON from before an involuntary reset.
  toggle_.SetEnabled(true);

  StartController();  // processes the fail-safe pending Disable

  EXPECT_FALSE(toggle_.IsEnabled());
  EXPECT_EQ(toggle_.toggle_count(), 1u);
}

// A genuinely resumed session must keep the relay energized — the boot
// default is overridden before Start().
TEST_F(MachineControllerTest, KeepToggleEnabledForResumeOverridesBootDefault) {
  toggle_.SetEnabled(true);
  controller_->KeepToggleEnabledForResume();

  StartController();

  EXPECT_TRUE(toggle_.IsEnabled());
  // Already ON and asked to stay ON — no toggle should have fired.
  EXPECT_EQ(toggle_.toggle_count(), 0u);
}

TEST_F(MachineControllerTest, ToggleErrorDoesNotCrash) {
  StartController();

  toggle_.SetNextError(pw::Status::Internal());

  app_state::SessionInfo session;
  session.user_label = "TestUser";
  controller_->OnSessionStarted(session);
  Tick();

  // Toggle should not have changed state because of the injected error.
  EXPECT_FALSE(toggle_.IsEnabled());
}

TEST_F(MachineControllerTest, FailedDisableIsRetriedUntilItLands) {
  // E.g. the boot fail-safe before the gateway link is up (ADR-0054).
  toggle_.SetEnabled(true);
  toggle_.SetNextError(pw::Status::Unavailable());
  StartController();
  EXPECT_TRUE(toggle_.IsEnabled());

  time_provider_.AdvanceTime(std::chrono::seconds(31));
  dispatcher_.RunUntilStalled();
  Tick();
  EXPECT_FALSE(toggle_.IsEnabled());
}

TEST_F(MachineControllerTest, NewSessionCancelsDisableRetry) {
  toggle_.SetEnabled(true);
  toggle_.SetNextError(pw::Status::Unavailable());
  StartController();

  controller_->OnSessionStarted(app_state::SessionInfo{});
  Tick();
  EXPECT_TRUE(toggle_.IsEnabled());
  time_provider_.AdvanceTime(std::chrono::seconds(31));
  dispatcher_.RunUntilStalled();
  Tick();
  EXPECT_TRUE(toggle_.IsEnabled());  // the session's Enable stands
}

TEST_F(MachineControllerTest, FailedEnableReportsOnce) {
  int failures = 0;
  controller_->SetOnEnableFailed([&failures] { ++failures; });
  StartController();
  toggle_.SetNextError(pw::Status::Unavailable());
  controller_->OnSessionStarted(app_state::SessionInfo{});
  Tick();
  EXPECT_EQ(failures, 1);
}

// --- Sensor + Controller wiring ---

TEST_F(MachineControllerTest, SensorCallbackUpdatesMachineRunning) {
  MockMachineSensor sensor;
  sensor.SetCallback(
      [this](bool running) { controller_->OnMachineRunning(running); });

  StartController();
  sensor.Start(dispatcher_);

  // Initial callback fires false
  EXPECT_FALSE(controller_->IsMachineRunning());

  sensor.SetRunning(true);
  EXPECT_TRUE(controller_->IsMachineRunning());

  sensor.SetRunning(false);
  EXPECT_FALSE(controller_->IsMachineRunning());
}

TEST_F(MachineControllerTest, IsToggleEnabledReflectsState) {
  StartController();
  EXPECT_FALSE(controller_->IsToggleEnabled());

  app_state::SessionInfo session;
  session.user_label = "TestUser";
  controller_->OnSessionStarted(session);
  Tick();

  EXPECT_TRUE(controller_->IsToggleEnabled());
}

// --- In-use accumulation (BillableDurationSource) ---

TEST_F(MachineControllerTest, BillableElapsedAccumulatesRunningIntervals) {
  app_state::SessionInfo session;
  controller_->OnSessionStarted(session);
  EXPECT_EQ(controller_->BillableElapsed(),
            pw::chrono::SystemClock::duration::zero());

  // Run for 30s.
  controller_->OnMachineRunning(true);
  time_provider_.AdvanceTime(std::chrono::seconds(30));
  controller_->OnMachineRunning(false);

  // Idle for 60s — must not count.
  time_provider_.AdvanceTime(std::chrono::seconds(60));

  // Run for another 30s.
  controller_->OnMachineRunning(true);
  time_provider_.AdvanceTime(std::chrono::seconds(30));
  controller_->OnMachineRunning(false);

  EXPECT_EQ(
      std::chrono::duration_cast<std::chrono::seconds>(
          controller_->BillableElapsed()),
      std::chrono::seconds(60));
}

TEST_F(MachineControllerTest, BillableElapsedIncludesInProgressInterval) {
  app_state::SessionInfo session;
  controller_->OnSessionStarted(session);

  controller_->OnMachineRunning(true);
  time_provider_.AdvanceTime(std::chrono::seconds(45));

  // Still running — BillableElapsed includes the open interval.
  EXPECT_EQ(std::chrono::duration_cast<std::chrono::seconds>(
                controller_->BillableElapsed()),
            std::chrono::seconds(45));
}

TEST_F(MachineControllerTest, BillableElapsedSeedsWhenAlreadyRunningAtStart) {
  // Machine already reports running before the session begins.
  controller_->OnMachineRunning(true);

  app_state::SessionInfo session;
  controller_->OnSessionStarted(session);  // must seed the open interval

  time_provider_.AdvanceTime(std::chrono::seconds(20));
  EXPECT_EQ(std::chrono::duration_cast<std::chrono::seconds>(
                controller_->BillableElapsed()),
            std::chrono::seconds(20));
}

TEST_F(MachineControllerTest, BillableElapsedResetsOnNewSession) {
  app_state::SessionInfo session;
  controller_->OnSessionStarted(session);
  controller_->OnMachineRunning(true);
  time_provider_.AdvanceTime(std::chrono::seconds(30));
  controller_->OnMachineRunning(false);

  app_state::MachineUsage usage;
  controller_->OnSessionEnded(session, usage);

  // New session resets the accumulator.
  controller_->OnSessionStarted(session);
  EXPECT_EQ(controller_->BillableElapsed(),
            pw::chrono::SystemClock::duration::zero());
}

}  // namespace
}  // namespace maco::machine_control
