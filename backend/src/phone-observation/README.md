# Screenshot observation runtime

ObservationRuntime collects and commits screenshots through protocol v2. Model results contain the PNG, observation ID, screen/image geometry, visual stability, actionable status, the inputFocusVerified boolean (whether the frame carries device-verified input focus evidence) and a concrete actionError when commit fails. No tree, components, foreground app or accessibility window fields are collected or projected.

The device verifies input focus at capture time and exposes only that boolean; focus details stay on the device. Missing focus limits input only. All action tools use the same backend post-action capture path; failures preserve native dispatch facts and never replay the action. Tools and schemas remain declared in ../tools.

The workbench uses this same screenshot observation. Permission/privacy choices trigger ask_human; visual actionability does not authorize consent.
