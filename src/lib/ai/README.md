# AI Module Documentation

## External Dependencies

There is no external AI backend service. All AI requests are made directly
from the browser to the cloud provider selected in the AI panel (see
`MultiProviderAdapter.ts` and `providers.ts`). Each provider needs its own
API key; keys are held in memory for the session and are never written to
disk.

Local, in-browser AI (`LocalAISculptor`, WebLLM) exists as library code but
is not wired into the UI: the AI panel's local branch does not run any model.
