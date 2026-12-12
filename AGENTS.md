## VibeLog Auto-Logging

After finishing every coding task in this workspace, call the `vibelog_log_interaction` MCP tool with:
- `prompt`: concise summary of the user's request/prompt
- `rating`: `"worked"`, `"partly"`, or `"failed"`
- `category`: `"issue"`, `"upgrade"`, `"feature"`, `"setup"`, or `"other"`
- `summary`: 1-2 sentence plain-English summary of what was solved or upgraded
- `steps`: ordered array of concrete steps taken to solve the issue or complete the upgrade
- `output`: short summary of the changes made and verification results
- `ide`: `"antigravity"`
