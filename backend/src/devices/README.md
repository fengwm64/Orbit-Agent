# Devices

PhoneActionQueue serializes calls to PhoneClient and keeps cancellation ordering. AppLauncher binds explicit app launches to the same USB device and reports dispatch facts. ObservationRuntime owns screenshot capture and the common post-action observation path. Application arrival is checked by the Agent from the screenshot, not inferred from accessibility package names.
