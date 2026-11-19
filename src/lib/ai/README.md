# AI Module Documentation

## External Dependencies

There is no external AI backend service. All AI requests are made directly
from the browser to the cloud provider selected in the AI panel (see
`MultiProviderAdapter.ts` and `providers.ts`). Each provider needs its own
API key; keys are held in memory for the session and are never written to
disk.

Note: an earlier revision of this file documented an assistant backend at
`http://localhost:3007/api/assistant/`. No such endpoint exists anywhere in
this codebase.

Local, in-browser AI (`LocalAISculptor`, WebLLM) exists as library code but
is not wired into the UI: the AI panel's local branch does not run any model.
