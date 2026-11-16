# Screenshot observation runtime

ObservationRuntime collects and commits screenshots through protocol v2. Model results contain the PNG, observation ID, screen/image geometry, visual stability, actionable status and a concrete actionError when commit fails. No tree, components, foreground app or accessibility window fields are collected or projected.

The device retains optional input focus evidence privately. Missing focus limits input only. All action tools use the same backend post-action capture path; failures preserve native dispatch facts and never replay the action. Tools and schemas remain declared in ../tools.

The workbench and replay use this same screenshot observation. Permission/privacy choices trigger ask_human; visual actionability does not authorize consent.
