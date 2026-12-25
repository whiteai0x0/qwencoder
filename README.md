# Qwen Code Studio

A local Windows desktop IDE prototype inspired by VS Code, with a Qwen coding-agent panel.

## Included in this starter

- Electron desktop window with context isolation and a preload bridge.
- React + TypeScript interface.
- Monaco code editor.
- Native **Open Folder** dialog.
- Project file listing and opening.
- Edit and save text files inside the selected project.
- Agent task composer UI (currently a placeholder; it does not call Ollama yet).
- Terminal panel UI (currently a placeholder; it does not execute shell commands yet).

## Requirements

- Windows 10/11
- Node.js 20.19+ or 22.12+
- npm

## Install

Open PowerShell in this folder:

```powershell
npm install
```

## Run as a desktop app

```powershell
npm run dev
```

This starts Vite and opens the Electron desktop window.

## Build the frontend

```powershell
npm run build
```

## Notes

- The renderer does not have direct Node.js access. Local folder and file operations go through a small, context-isolated Electron preload API.
- File operations are restricted to the selected project directory.
- The initial terminal and agent panels are UI placeholders. The next development milestone is to connect the agent backend to Ollama and implement controlled terminal execution.
- Do not give an autonomous agent unrestricted access to your machine. Add approval prompts and an isolated execution environment before enabling arbitrary command execution.


## Milestone 6: Autonomous coding workflow

When a project folder is open, messages sent to Qwen Agent run in **Agent mode**. The agent can:

- Inspect the project tree and read relevant source files.
- Create or update files inside the selected project folder.
- Run project commands using the approved `npm`, `node`, `python`, `py`, and `git` executables.
- Review command output, respond to errors, and make follow-up edits.
- Show tool activity and results in the agent conversation.

Without an open folder, the panel remains in chat-only mode. Agent runs have a 14-step tool-call limit. File reads and writes are limited to the selected project path and files up to 500 KB. Command execution has a 60-second timeout and 1 MB output cap. The agent does not have a separate approval dialog for each file edit or command: only use Agent mode on projects and dependencies you trust, review its changes, and commit or back up important work before asking it to make large changes. Commands run with your Windows user permissions. The command allowlist is a guardrail, not a sandbox.

The selected Ollama model must support the Ollama chat tools interface. If the model does not issue tool calls, it may answer conversationally without modifying files.


## Milestone 7: Agent approval and change review

- Every agent-proposed file creation or replacement displays an approval dialog before the write occurs.
- Every agent terminal command requires explicit approval before execution.
- Rejected actions are returned to the model as tool results so it can choose another approach or explain the limitation.
- Approval requests time out and are rejected automatically after two minutes.
- The file approval dialog shows the target path, create/update action, previous/new sizes, and a preview of the proposed new content. This is a content preview, not a full unified diff.

## Milestone 8: Git integration

- Use the Git icon in the Explorer header to view the current branch, working-tree status, and unstaged diff.
- The agent can call `git_status` and `git_diff` tools to inspect repository state before making changes.
- Git commands issued through the agent's general command tool still require approval.
- Git must be installed and available on PATH, and the selected project must be inside a Git repository for repository details to work.

## Safety notes for Milestones 7-8

Approval prompts are a user confirmation layer, not a security sandbox. Approved commands still run with the current Windows user's permissions. Review command arguments and file previews before approving. The current Git panel shows unstaged changes; staged changes and commit creation are not yet exposed as dedicated UI workflows.


## Agent workspace UI (0.8.1)

- The conversation automatically follows new messages and live updates.
- Agent tool details are shown as a compact, temporary activity indicator instead of a growing log in the chat. The activity indicator disappears when the task finishes; the final answer remains in the conversation.
- The integrated PowerShell terminal is closed by default and can be opened from the editor toolbar when needed. Agent-run commands do not open the terminal panel.
- Use the Stop button in the agent panel to cancel an active Ollama response or agent run. Active child processes are terminated when possible. Changes already approved and written to disk are not automatically rolled back.


## Agent Runtime Update (0.9.0)

- General questions and greetings can be answered without project inspection.
- Project-specific questions trigger targeted project discovery and file reading.
- `search_files` locates symbols and text instead of guessing source paths.
- Recent conversation turns are passed into project-agent tasks for follow-up context.
- Tool results are returned to the model before it chooses the next action.
- The runtime emits concise status events while thinking, inspecting, editing, and checking.
- The runtime has bounded iteration and tool-call limits and supports cancellation.
- File writes and commands still require explicit user approval.

The model interprets user intent and chooses tools. The runtime validates and executes tool calls; it does not treat tool-call-shaped text as a completed action.


## Action-oriented agent update

The agent is instructed to execute imperative tasks rather than merely explain them. It can:
- Create project directories and files in the selected workspace.
- Run approved project commands, including `npm`, `npx`, Python, Node.js, Git, and Winget.
- Install Windows software through Winget after checking whether it is already installed and receiving user approval.
- Verify installations and project builds using command output.

System-level software installation and terminal commands always require explicit approval. The agent must report blockers honestly and must not claim success without tool output.


## Agent runtime (0.11)

The coding-agent execution loop is separated from Electron IPC in `electron/agent/runtime.cjs`. Task lifecycle counters and terminal states are managed by `electron/agent/task-state.cjs`. The Electron main process supplies the Ollama transport, workspace, tool executor, and UI event adapter.

For edits to existing files, the agent can use `apply_patch`: it requires an exact, unique original text match, requests approval, and writes the updated file through a temporary file before replacing the original. `safePath` also resolves existing filesystem ancestors so workspace symlinks cannot silently escape the selected project.

Run the runtime unit tests with `npm test`.


## Project Context Engine (0.12)

Before an agent task starts, the runtime builds a bounded project overview containing a filtered file tree and available root-level instructions and project manifests. The `get_project_context` tool can build a focused overview for a subdirectory and task area.

The context builder skips hidden entries, dependencies, and common generated/build folders; does not follow symbolic links; checks resolved paths against the selected workspace; and limits included file and total context sizes. It is a starting overview, not a substitute for reading the exact source files involved in a change. The agent should still use `read_file` and `search_files` to inspect implementation details before editing.

Run the automated checks with `npm test`.
