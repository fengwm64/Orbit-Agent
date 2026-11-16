# Action execution

ActionController serializes capture and action dispatch, deduplicates request IDs and retains native results. SnapshotStore binds image evidence to connection revision, screen geometry, expiration and consumption. Coordinates map from image pixels to screen pixels; taps additionally compare current image regions.

AndroidActionDriver implements gestures and navigation; AndroidImeInput checks private InputFocus evidence and the current editor before input or IME keys. GestureSequence preserves multi-stroke drag ordering and partial-execution semantics. Backend performs post-action capture without redispatching native actions.
